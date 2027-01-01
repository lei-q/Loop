//! Commands for the Loop UI. Pages call these and re-read after each change; the engine also
//! emits a `loop://changed` event whenever the orchestrator reports something.

use crate::commands::AppState;
use crate::takeover::Client;
use loop_core::view;
use serde::Serialize;
use serde_json::{Value, json};
use tauri::State;

type R<T> = Result<T, String>;
fn e(err: anyhow::Error) -> String {
    format!("{err:#}")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodayView {
    desktop_bookmarks: Vec<String>,
    cycle: Value,
    sentence: String,
    asks: Vec<view::AskView>,
    drafts: Vec<view::DraftView>,
    accounts: Vec<view::AccountView>,
    /// Complete counts for the rolling day, independent of the display sample.
    done_24h: i64,
    failed_24h: i64,
    /// 刚刚处理完: recent finished runs, newest first.
    recent: Vec<view::RunView>,
    updated_at: i64,
}

#[tauri::command]
pub fn loop_weekly_review(state: State<'_, AppState>) -> R<Value> {
    loop_core::summary::weekly_review(&state.engine.store).map_err(e)
}

#[tauri::command]
pub fn loop_desktop_bookmark(state: State<'_, AppState>, id: String, mark: bool) -> R<()> {
    desktop_bookmark_impl(&state, id, mark)
}

pub fn desktop_bookmark_impl(state: &AppState, id: String, mark: bool) -> R<()> {
    view::desktop_bookmarks(&state.engine.store, Some((&id, mark))).map_err(e)?;
    state.engine.bus.emit("changed", json!([]));
    Ok(())
}

#[tauri::command]
pub fn loop_today(state: State<'_, AppState>) -> R<TodayView> {
    today_impl(&state)
}

/// `loop_today` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn today_impl(state: &AppState) -> R<TodayView> {
    let s = &state.engine.store;
    let facts = loop_core::summary::facts(s, 24).map_err(e)?;
    let since = loop_core::runlog::now_ms() - 24 * 3_600_000;
    let mut recent: Vec<view::RunView> = view::runs(s, None, None, since)
        .map_err(e)?
        .into_iter()
        .filter(|r| r.status == "done" && r.ended_at.is_some_and(|at| at >= since))
        .collect();
    recent.sort_by_key(|r| std::cmp::Reverse(r.ended_at));
    recent.truncate(8);
    loop_core::cycle::sync_drafts(s).map_err(e)?;
    Ok(TodayView {
        desktop_bookmarks: view::desktop_bookmarks(s, None).map_err(e)?,
        cycle: loop_core::cycle::board(s).map_err(e)?,
        done_24h: facts.runs_done,
        failed_24h: facts.runs_failed,
        sentence: loop_core::summary::one_line(&facts),
        asks: view::asks(s).map_err(e)?,
        drafts: view::drafts(s).map_err(e)?,
        accounts: view::accounts(s).map_err(e)?,
        recent,
        updated_at: loop_core::runlog::now_ms(),
    })
}

#[tauri::command]
pub fn loop_sma_specs() -> R<Vec<loop_core::sma::ScriptSpec>> {
    Ok(crate::sma::spec::all())
}

#[tauri::command]
pub fn loop_phones(state: State<'_, AppState>) -> R<Vec<view::PhoneView>> {
    phones_impl(&state)
}

/// `loop_phones` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn phones_impl(state: &AppState) -> R<Vec<view::PhoneView>> {
    view::phones(&state.engine.store).map_err(e)
}

#[tauri::command]
pub fn loop_accounts(state: State<'_, AppState>) -> R<Vec<view::AccountView>> {
    accounts_impl(&state)
}

/// `loop_accounts` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn accounts_impl(state: &AppState) -> R<Vec<view::AccountView>> {
    view::accounts(&state.engine.store).map_err(e)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountDetail {
    account: Option<view::AccountView>,
    jobs: Vec<view::JobView>,
    runs: Vec<view::RunView>,
    memories: Vec<view::MemoryView>,
    persona: Value,
    snapshot: Option<loop_core::stats::Snapshot>,
    vs_usual: Vec<loop_core::stats::VsUsual>,
    contents: Vec<loop_core::publish::Content>,
}

#[tauri::command]
pub fn loop_account(state: State<'_, AppState>, id: String) -> R<AccountDetail> {
    account_impl(&state, id)
}

/// `loop_account` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn account_impl(state: &AppState, id: String) -> R<AccountDetail> {
    let s = &state.engine.store;
    let account = view::accounts(s)
        .map_err(e)?
        .into_iter()
        .find(|a| a.id == id);
    let since = loop_core::runlog::now_ms() - 7 * 86_400_000;
    let snapshot = loop_core::stats::latest(s, &id).map_err(e)?;
    let vs = snapshot
        .as_ref()
        .map(|sn| loop_core::stats::vs_usual(&sn.posts))
        .unwrap_or_default();
    let persona = match &account {
        Some(a) => {
            let mut p = s.persona_json(&a.persona_id).map_err(e)?;
            p["goal"] = json!(loop_core::assistant::goal_of(s, &a.id));
            p
        }
        None => Value::Null,
    };
    Ok(AccountDetail {
        jobs: view::jobs(s, &id).map_err(e)?,
        runs: view::runs(s, None, Some(&id), since).map_err(e)?,
        memories: view::memories(s, &id).map_err(e)?,
        persona,
        snapshot,
        vs_usual: vs,
        contents: loop_core::publish::list(s, Some(&id)).map_err(e)?,
        account,
    })
}

#[tauri::command]
pub fn loop_phone_runs(
    state: State<'_, AppState>,
    phone_id: Option<String>,
    since: i64,
) -> R<Vec<view::RunView>> {
    phone_runs_impl(&state, phone_id, since)
}

/// `loop_phone_runs` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn phone_runs_impl(
    state: &AppState,
    phone_id: Option<String>,
    since: i64,
) -> R<Vec<view::RunView>> {
    view::runs(&state.engine.store, phone_id.as_deref(), None, since).map_err(e)
}

#[tauri::command]
pub fn loop_trace(
    state: State<'_, AppState>,
    run_id: String,
) -> R<Vec<loop_core::runlog::TraceStep>> {
    trace_impl(&state, run_id)
}

/// `loop_trace` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn trace_impl(state: &AppState, run_id: String) -> R<Vec<loop_core::runlog::TraceStep>> {
    loop_core::runlog::trace(&state.engine.store, &run_id).map_err(e)
}

/// Keep (`merged`) or drop (`rejected`) a selector the vision fallback learned.
#[tauri::command]
pub fn loop_patch_set(state: State<'_, AppState>, id: String, status: String) -> R<()> {
    patch_set_impl(&state, id, status)
}

/// `loop_patch_set` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn patch_set_impl(state: &AppState, id: String, status: String) -> R<()> {
    loop_core::runlog::set_patch_status(&state.engine.store, &id, &status).map_err(e)
}

/// A step's screenshot as a data URL. Only files under the runs folder can be read.
#[tauri::command]
pub fn loop_step_shot(state: State<'_, AppState>, path: String) -> R<String> {
    step_shot_impl(&state, path)
}

/// `loop_step_shot` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn step_shot_impl(state: &AppState, path: String) -> R<String> {
    let root = std::fs::canonicalize(&state.engine.paths.runs).map_err(|x| x.to_string())?;
    let file = std::fs::canonicalize(&path).map_err(|x| x.to_string())?;
    if !file.starts_with(&root) || file.extension().and_then(|x| x.to_str()) != Some("png") {
        return Err("不是运行截图".into());
    }
    let bytes = std::fs::read(&file).map_err(|x| x.to_string())?;
    use base64::Engine as _;
    Ok(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

// ---- actions ----

#[tauri::command]
pub fn loop_send_draft(
    state: State<'_, AppState>,
    id: String,
    text: Option<String>,
    reviewed: Option<loop_core::memory::ReviewedDraft>,
) -> R<Value> {
    send_draft_impl(&state, id, text, reviewed)
}

/// `loop_send_draft` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn send_draft_impl(
    state: &AppState,
    id: String,
    text: Option<String>,
    reviewed: Option<loop_core::memory::ReviewedDraft>,
) -> R<Value> {
    let s = &state.engine.store;
    let kind: String = s.draft_kind(&id).map_err(e)?;
    if kind == "caption" {
        return Err("文案请在「账号 · 内容」里确认（要推素材、排时间）".into());
    }
    let d = loop_core::memory::confirm_reviewed(s, &id, text.as_deref(), reviewed.as_ref())
        .map_err(e)?;
    Ok(json!(d))
}

#[tauri::command]
pub fn loop_drop_draft(
    state: State<'_, AppState>,
    id: String,
    reason: Option<String>,
    reviewed: Option<loop_core::memory::ReviewedDraft>,
) -> R<()> {
    drop_draft_impl(&state, id, reason, reviewed)
}

/// `loop_drop_draft` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn drop_draft_impl(
    state: &AppState,
    id: String,
    reason: Option<String>,
    reviewed: Option<loop_core::memory::ReviewedDraft>,
) -> R<()> {
    if state.engine.store.draft_kind(&id).map_err(e)? == "caption" {
        return Err("请在今天按当前审核版本撤回文案".into());
    }
    loop_core::memory::drop_reviewed(
        &state.engine.store,
        &id,
        reason.as_deref(),
        reviewed.as_ref(),
    )
    .map(|_| ())
    .map_err(e)
}

#[tauri::command]
pub fn loop_close_ask(state: State<'_, AppState>, id: String, done: bool) -> R<()> {
    close_ask_impl(&state, id, done)
}

/// `loop_close_ask` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn close_ask_impl(state: &AppState, id: String, done: bool) -> R<()> {
    if loop_core::cycle::get(&state.engine.store, &id).is_ok() {
        return Err("请回到今天处理这条运营工作".into());
    }
    view::close_ask(&state.engine.store, &id, done).map_err(e)
}

/// Take a phone over (`take`) or hand it back. Refused while another screen holds it:
/// that one hands it back, or this one uses `loop_takeover_steal`.
#[tauri::command]
pub fn loop_takeover(
    state: State<'_, AppState>,
    phone_id: String,
    take: bool,
    temporary: Option<bool>,
) -> R<()> {
    if !take && temporary == Some(true) {
        return crate::takeover::end_setup(&state.engine, &phone_id);
    }
    takeover_impl(&state, phone_id, take, &Client::desktop())
}

/// `loop_takeover` without Tauri: the host dispatch table (`dispatch.rs`) calls this too, with
/// the screen that asked.
pub fn takeover_impl(state: &AppState, phone_id: String, take: bool, who: &Client) -> R<()> {
    crate::takeover::set(&state.engine, &phone_id, who, take, false)
}

/// 抢回: take the phone from whoever holds it. They are told.
#[tauri::command]
pub fn loop_takeover_steal(state: State<'_, AppState>, phone_id: String) -> R<()> {
    takeover_steal_impl(&state, phone_id, &Client::desktop())
}

pub fn takeover_steal_impl(state: &AppState, phone_id: String, who: &Client) -> R<()> {
    crate::takeover::set(&state.engine, &phone_id, who, true, true)
}

/// Who holds which phone: `[{ phoneId, client: { id, name }, since }]`.
#[tauri::command]
pub fn loop_takeover_holders(state: State<'_, AppState>) -> R<Vec<Value>> {
    takeover_holders_impl(&state)
}

pub fn takeover_holders_impl(state: &AppState) -> R<Vec<Value>> {
    Ok(state
        .engine
        .holders
        .all()
        .into_iter()
        .map(|(phone, h)| json!({ "phoneId": phone, "client": h.client, "since": h.since }))
        .collect())
}

#[tauri::command]
pub fn loop_takeover_state(state: State<'_, AppState>) -> R<Vec<String>> {
    takeover_state_impl(&state)
}

/// `loop_takeover_state` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn takeover_state_impl(state: &AppState) -> R<Vec<String>> {
    let s = &state.engine.store;
    Ok(view::phones(s)
        .map_err(e)?
        .into_iter()
        .filter(|p| state.engine.orch.takeover(&p.id).is_held())
        .map(|p| p.id)
        .collect())
}

#[tauri::command]
pub fn loop_set_reply_rules(
    state: State<'_, AppState>,
    job_id: String,
    rules: Vec<loop_core::tasks::ReplyRule>,
) -> R<()> {
    loop_core::tasks::set_reply_rules(&state.engine.store, &job_id, rules).map_err(e)
}

#[tauri::command]
pub fn loop_set_trust(state: State<'_, AppState>, job_id: String, trust: String) -> R<()> {
    set_trust_impl(&state, job_id, trust)
}

/// `loop_set_trust` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn set_trust_impl(state: &AppState, job_id: String, trust: String) -> R<()> {
    loop_core::memory::set_trust(&state.engine.store, &job_id, &trust).map_err(e)
}

#[tauri::command]
pub fn loop_run_job(state: State<'_, AppState>, job_id: String) -> R<String> {
    run_job_impl(&state, job_id)
}

/// `loop_run_job` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn run_job_impl(state: &AppState, job_id: String) -> R<String> {
    state.engine.orch.trigger(&job_id).map_err(e)
}

#[tauri::command]
pub fn loop_delete_memory(state: State<'_, AppState>, id: String) -> R<()> {
    delete_memory_impl(&state, id)
}

/// `loop_delete_memory` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn delete_memory_impl(state: &AppState, id: String) -> R<()> {
    loop_core::memory::delete(&state.engine.store, &id).map_err(e)
}

#[tauri::command]
pub fn loop_add_memory(
    state: State<'_, AppState>,
    account_id: String,
    kind: String,
    text: String,
) -> R<String> {
    add_memory_impl(&state, account_id, kind, text)
}

/// `loop_add_memory` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn add_memory_impl(
    state: &AppState,
    account_id: String,
    kind: String,
    text: String,
) -> R<String> {
    loop_core::memory::add(
        &state.engine.store,
        &account_id,
        &kind,
        "you",
        &text,
        json!({}),
    )
    .map_err(e)
}

#[tauri::command]
pub fn loop_flag_step(
    state: State<'_, AppState>,
    run_id: String,
    seq: u32,
    reason: String,
    note: String,
) -> R<Value> {
    flag_step_impl(&state, run_id, seq, reason, note)
}

/// `loop_flag_step` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn flag_step_impl(
    state: &AppState,
    run_id: String,
    seq: u32,
    reason: String,
    note: String,
) -> R<Value> {
    loop_core::feedback::flag_step(&state.engine.store, &run_id, seq, &reason, &note)
        .map(|r| json!(r))
        .map_err(e)
}

#[tauri::command]
pub fn loop_set_account_goal(
    state: State<'_, AppState>,
    account_id: String,
    goal: String,
) -> R<()> {
    set_account_goal_impl(&state, account_id, goal)
}

pub fn set_account_goal_impl(state: &AppState, account_id: String, goal: String) -> R<()> {
    if goal.trim().chars().count() > 500 {
        return Err("运营目标不能超过 500 字".into());
    }
    loop_core::assistant::set_goal(&state.engine.store, &account_id, &goal).map_err(e)
}

#[tauri::command]
pub fn loop_set_persona(
    state: State<'_, AppState>,
    account_id: String,
    name: String,
    voice: String,
    rules: Vec<String>,
    bio: Option<String>,
    goal: Option<String>,
) -> R<()> {
    set_persona_impl(&state, account_id, name, voice, rules, bio, goal)
}

/// `loop_set_persona` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn set_persona_impl(
    state: &AppState,
    account_id: String,
    name: String,
    voice: String,
    rules: Vec<String>,
    bio: Option<String>,
    goal: Option<String>,
) -> R<()> {
    let s = &state.engine.store;
    s.update_persona(&account_id, &name, &voice, &rules, bio.as_deref())
        .map_err(e)?;
    if let Some(g) = goal {
        loop_core::assistant::set_goal(s, &account_id, &g).map_err(e)?;
    }
    Ok(())
}

#[tauri::command]
pub fn loop_set_publish_zone(
    state: State<'_, AppState>,
    account_id: String,
    country: String,
    zone: String,
) -> R<()> {
    state
        .engine
        .store
        .set_publish_zone(&account_id, &country, &zone)
        .map_err(e)?;
    state.engine.bus.emit("changed", ());
    Ok(())
}

#[tauri::command]
pub async fn loop_set_account_topic(
    state: State<'_, AppState>,
    account_id: String,
    topic: String,
) -> R<()> {
    set_account_topic_impl(&state, account_id, topic).await
}

#[tauri::command]
pub fn loop_assign_persona(
    state: State<'_, AppState>,
    account_id: String,
    persona_id: String,
) -> R<()> {
    assign_persona_impl(&state, account_id, persona_id)
}

#[tauri::command]
pub fn loop_change_persona_links(
    state: State<'_, AppState>,
    account_id: String,
    persona_id: String,
    changes: Vec<(String, String)>,
) -> R<()> {
    change_persona_links_impl(&state, account_id, persona_id, changes)
}

pub fn change_persona_links_impl(
    state: &AppState,
    account_id: String,
    persona_id: String,
    changes: Vec<(String, String)>,
) -> R<()> {
    state
        .engine
        .store
        .change_persona_links(&account_id, &persona_id, &changes)
        .map_err(e)
}

/// `loop_assign_persona` without Tauri for the host dispatch table.
pub fn assign_persona_impl(state: &AppState, account_id: String, persona_id: String) -> R<()> {
    state
        .engine
        .store
        .assign_persona(&account_id, &persona_id)
        .map_err(e)
}

/// `loop_set_account_topic` without Tauri for the host dispatch table.
pub async fn set_account_topic_impl(state: &AppState, account_id: String, topic: String) -> R<()> {
    state
        .engine
        .request(loop_core::ipc::Command::AccountTopic {
            account: account_id,
            topic,
        })
        .await
}

/// 添加手机 + 第一个号 (首次使用). The phone id is the adb serial.
#[tauri::command]
pub fn loop_add_account(
    state: State<'_, AppState>,
    serial: String,
    region: String,
    handle: String,
    persona: String,
    voice: String,
    rules: Vec<String>,
    platform: Option<String>,
    persona_id: Option<String>,
    defer_routines: Option<bool>,
) -> R<String> {
    add_account_impl(
        &state,
        serial,
        region,
        handle,
        persona,
        voice,
        rules,
        platform,
        persona_id,
        defer_routines,
    )
}

/// `loop_add_account` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn add_account_impl(
    state: &AppState,
    serial: String,
    region: String,
    handle: String,
    persona: String,
    voice: String,
    rules: Vec<String>,
    platform: Option<String>,
    persona_id: Option<String>,
    defer_routines: Option<bool>,
) -> R<String> {
    let s = &state.engine.store;
    let platform = platform.as_deref().unwrap_or("xhs");
    let id = s
        .add_platform_account(&serial, &region, &handle, platform)
        .map_err(e)?;
    if let Some(persona_id) = persona_id.filter(|id| !id.trim().is_empty()) {
        s.assign_persona(&id, persona_id.trim()).map_err(e)?;
    } else {
        s.set_persona(&id, &persona, &voice, &rules, None)
            .map_err(e)?;
    }
    // The first profile collection is a read-only run on the phone. It is queued here so the
    // same behavior applies to the first-run page and the later "add account" sheet.
    queue_profile_sync(state, &id, &serial, platform).map_err(e)?;
    if platform != "xhs" || defer_routines == Some(true) {
        return Ok(id);
    }
    // Default jobs (MVP): morning check, reads twice a day, replies every 2 hours (先给我看).
    use loop_core::orchestrator::{PRIO_READ, PRIO_REPLY, ensure_job};
    use loop_core::policy::Trust;
    ensure_job(
        s,
        &id,
        "xhs.morning_check",
        "at 07:20 jitter 10m",
        PRIO_READ,
        Trust::Auto,
    )
    .map_err(e)?;
    ensure_job(
        s,
        &id,
        "xhs.read_stats",
        "at 07:30,19:30 jitter 10m",
        PRIO_READ,
        Trust::Auto,
    )
    .map_err(e)?;
    ensure_job(
        s,
        &id,
        "xhs.reply_comments",
        "every 2h jitter 15m",
        PRIO_REPLY,
        Trust::Confirm,
    )
    .map_err(e)?;
    Ok(id)
}

fn queue_profile_sync(
    state: &AppState,
    account_id: &str,
    phone_id: &str,
    platform: &str,
) -> anyhow::Result<String> {
    let profile_id = format!("{platform}.profile_sync");
    let profile_path = loop_core::orchestrator::skill_path(&state.engine.paths.skills, &profile_id);
    if !profile_path.exists() {
        return Ok(String::new());
    }
    let s = &state.engine.store;
    loop_core::profile::mark_pending(s, account_id)?;
    let profile_skill = loop_core::skill::Skill::load(&profile_path)?;
    loop_core::orchestrator::queue_once(
        s,
        &profile_skill,
        phone_id,
        Some(account_id),
        &json!({}),
        None,
    )
}

#[tauri::command]
pub fn loop_refresh_account_profile(state: State<'_, AppState>, account_id: String) -> R<String> {
    refresh_account_profile_impl(&state, account_id)
}

/// Queue the platform-specific, read-only profile collector again.
pub fn refresh_account_profile_impl(state: &AppState, account_id: String) -> R<String> {
    let account = loop_core::view::accounts(&state.engine.store)
        .map_err(e)?
        .into_iter()
        .find(|a| a.id == account_id)
        .ok_or_else(|| "找不到这个账号".to_string())?;
    let id =
        queue_profile_sync(state, &account.id, &account.phone_id, &account.platform).map_err(e)?;
    if id.is_empty() {
        return Err(format!("暂不支持{}的账号资料抓取", account.platform));
    }
    Ok(id)
}

#[tauri::command]
pub async fn loop_new_post(
    state: State<'_, AppState>,
    account_id: String,
    brief: String,
    files: Vec<String>,
) -> R<Value> {
    new_post_impl(&state, account_id, brief, files).await
}

pub(crate) async fn write_caption(
    state: &AppState,
    account_id: &str,
    brief: &str,
    files: &[String],
    kind: &str,
) -> R<Value> {
    let engine = state.engine.clone();
    let s = &engine.store;
    let ctx = loop_core::memory::reply_context(s, account_id, brief).map_err(e)?;
    let images: Vec<String> = files
        .iter()
        .take(4)
        .filter_map(|f| std::fs::read(f).ok())
        .filter_map(|b| loop_core::agent::model_image_any(&b).ok())
        .map(|j| {
            use base64::Engine as _;
            base64::engine::general_purpose::STANDARD.encode(j)
        })
        .collect();
    let req = json!({
        "persona": ctx.persona, "account": { "handle": ctx.handle, "goal": ctx.goal },
        "rules": ctx.rules, "memories": ctx.memories, "references": ctx.references, "examples": [],
        "brief": brief, "images": images, "kind": kind, "accountId": account_id,
    });
    use loop_core::agent::Agent as _;
    let t0 = std::time::Instant::now();
    let res = engine.agent.call("caption", req).await.map_err(e)?;
    if let Some(model) = res["model"].as_str() {
        let usage: Option<loop_core::agent::Usage> =
            serde_json::from_value(res["usage"].clone()).ok();
        let _ = loop_core::runlog::record_call(
            s,
            Some(account_id),
            None,
            None,
            "caption",
            model,
            usage.as_ref(),
            res["costCny"].as_f64().unwrap_or(0.0),
            t0.elapsed().as_millis() as u64,
        );
    }
    Ok(res)
}

/// `loop_new_post` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn new_post_impl(
    state: &AppState,
    account_id: String,
    brief: String,
    files: Vec<String>,
) -> R<Value> {
    let engine = state.engine.clone();
    let s = &engine.store;
    let content_id = loop_core::publish::create(s, &account_id, &files, &brief).map_err(e)?;
    let c = loop_core::publish::get(s, &content_id).map_err(e)?;
    let res = write_caption(state, &account_id, &brief, &files, &c.kind).await?;
    let draft = loop_core::publish::propose_caption(
        s,
        &content_id,
        res["title"].as_str().unwrap_or_default(),
        res["body"].as_str().unwrap_or_default(),
    )
    .map_err(e)?;
    Ok(
        json!({ "contentId": content_id, "draftId": draft, "title": res["title"], "body": res["body"], "flags": res["flags"], "costCny": res["costCny"] }),
    )
}

#[tauri::command]
pub async fn loop_confirm_post(
    state: State<'_, AppState>,
    draft_id: String,
    title: Option<String>,
    body: Option<String>,
    at: Option<i64>,
) -> R<Value> {
    confirm_post_impl(&state, draft_id, title, body, at).await
}

/// `loop_confirm_post` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn confirm_post_impl(
    _state: &AppState,
    _draft_id: String,
    _title: Option<String>,
    _body: Option<String>,
    _at: Option<i64>,
) -> R<Value> {
    Err("请刷新「今天」，先确认内容，再核对当前版本并授权发布".into())
}

#[tauri::command]
pub fn loop_cancel_post(state: State<'_, AppState>, content_id: String) -> R<()> {
    cancel_post_impl(&state, content_id)
}

/// `loop_cancel_post` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn cancel_post_impl(state: &AppState, content_id: String) -> R<()> {
    loop_core::publish::cancel(&state.engine.store, &content_id).map_err(e)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    today: loop_core::runlog::UsageSummary,
    month: loop_core::runlog::UsageSummary,
    routes: Value,
    agent_running: bool,
    settings_path: String,
}

#[tauri::command]
pub async fn loop_usage(state: State<'_, AppState>) -> R<Usage> {
    usage_impl(&state).await
}

/// `loop_usage` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn usage_impl(state: &AppState) -> R<Usage> {
    let engine = state.engine.clone();
    let now = loop_core::runlog::now_ms();
    let day = now - (now + 8 * 3_600_000).rem_euclid(86_400_000);
    let month = now - 30 * 86_400_000;
    let routes = match engine.agent.get() {
        Some(a) => a.call("routes", json!({})).await.unwrap_or(Value::Null),
        None => Value::Null,
    };
    Ok(Usage {
        today: loop_core::runlog::usage_since(&engine.store, None, day).map_err(e)?,
        month: loop_core::runlog::usage_since(&engine.store, None, month).map_err(e)?,
        agent_running: engine.agent.get().is_some(),
        routes,
        settings_path: engine.paths.settings.display().to_string(),
    })
}

/// 设置 → 看屏幕 → 测试: one locate call on a made-up screen. Says whether the model
/// answered, picked the right element, how long it took and what it cost.
#[tauri::command]
pub async fn loop_test_vision(state: State<'_, AppState>) -> R<Value> {
    test_vision_impl(&state).await
}

/// `loop_test_vision` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn test_vision_impl(state: &AppState) -> R<Value> {
    use loop_core::agent::Agent as _;
    let engine = state.engine.clone();
    let (req, want) = loop_core::agent::vision_probe().map_err(e)?;
    let t0 = std::time::Instant::now();
    let r = engine.agent.locate(&req).await.map_err(e)?;
    let ms = t0.elapsed().as_millis() as u64;
    if let Some(model) = &r.model {
        let _ = loop_core::runlog::record_call(
            &engine.store,
            None,
            None,
            None,
            "locate",
            model,
            r.usage.as_ref(),
            r.cost_cny,
            ms,
        );
    }
    Ok(json!({
        "answered": r.model.is_some(),
        "ok": r.found && r.node == Some(want),
        "model": r.model,
        "ms": ms,
        "reason": r.reason,
        "costCny": r.cost_cny,
    }))
}

#[tauri::command]
pub async fn loop_restart_agent(state: State<'_, AppState>) -> R<bool> {
    restart_agent_impl(&state).await
}

/// `loop_restart_agent` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn restart_agent_impl(state: &AppState) -> R<bool> {
    let engine = state.engine.clone();
    engine.restart_agent().await;
    Ok(engine.agent.get().is_some())
}

#[tauri::command]
pub fn loop_health(state: State<'_, AppState>, days: f64) -> R<Value> {
    health_impl(&state, days)
}

/// `loop_health` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn health_impl(state: &AppState, days: f64) -> R<Value> {
    let r = loop_core::health::report(&state.engine.store, days).map_err(e)?;
    let h = state.engine.health.lock().unwrap().clone();
    Ok(json!({ "report": r, "selfHealing": h }))
}

// ---- 空间 · 可用流程 · 安排任务 · 添加手机 ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Spaces {
    catalog: &'static [loop_core::spaces::SpaceDef],
    installed: Vec<String>,
}

#[tauri::command]
pub fn loop_spaces(state: State<'_, AppState>) -> R<Spaces> {
    spaces_impl(&state)
}

/// `loop_spaces` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn spaces_impl(state: &AppState) -> R<Spaces> {
    Ok(Spaces {
        catalog: loop_core::spaces::catalog(),
        installed: loop_core::spaces::installed(&state.engine.store).map_err(e)?,
    })
}

#[tauri::command]
pub fn loop_set_space(state: State<'_, AppState>, id: String, on: bool) -> R<Vec<String>> {
    set_space_impl(&state, id, on)
}

/// `loop_set_space` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn set_space_impl(state: &AppState, id: String, on: bool) -> R<Vec<String>> {
    loop_core::spaces::set_installed(&state.engine.store, &id, on).map_err(e)
}

#[tauri::command]
pub fn loop_skills(
    state: State<'_, AppState>,
    space: String,
) -> R<Vec<loop_core::spaces::SkillCard>> {
    skills_impl(&state, space)
}

/// `loop_skills` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn skills_impl(state: &AppState, space: String) -> R<Vec<loop_core::spaces::SkillCard>> {
    loop_core::spaces::skills(&state.engine.store, &state.engine.paths.skills, &space).map_err(e)
}

/// 安排任务: hand a skill to an account (creates or updates its job). `now` also queues a run.
#[tauri::command]
pub fn loop_assign(
    state: State<'_, AppState>,
    account_id: String,
    skill_id: String,
    schedule: String,
    trust: Option<String>,
    params: Value,
    now: bool,
) -> R<String> {
    assign_impl(&state, account_id, skill_id, schedule, trust, params, now)
}

/// `loop_assign` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn assign_impl(
    state: &AppState,
    account_id: String,
    skill_id: String,
    schedule: String,
    trust: Option<String>,
    params: Value,
    now: bool,
) -> R<String> {
    let trust = match trust.as_deref() {
        Some("confirm") => Some(loop_core::policy::Trust::Confirm),
        Some("sample") => Some(loop_core::policy::Trust::Sample),
        Some("auto") => Some(loop_core::policy::Trust::Auto),
        _ => None,
    };
    // 空参数在更新日程时表示保留旧参数，须查看合并后的真实能力，不能把搜索任务当成纯浏览。
    if skill_id == loop_core::sma::BROWSE_JOB
        || (skill_id == "xhs.warmup" && params.get("run_seconds").is_some())
    {
        let effective = if params.is_null() {
            view::jobs(&state.engine.store, &account_id)
                .map_err(e)?
                .into_iter()
                .find(|j| j.skill_id == skill_id)
                .map(|j| j.params)
                .unwrap_or_else(|| json!({}))
        } else {
            params.clone()
        };
        if let Some(seconds) = loop_core::sma::queued(&skill_id, &effective) {
            seconds.map_err(e)?;
            crate::sma::routes::require_ready(loop_core::sma::Script::Browse).map_err(e)?;
        }
    }
    let job = loop_core::spaces::assign_with_plugins(
        &state.engine.store,
        &account_id,
        &skill_id,
        &schedule,
        trust,
        params,
        crate::sma_setup::enabled(),
    )
    .map_err(e)?;
    if now {
        state.engine.orch.trigger(&job).map_err(e)?;
    }
    Ok(job)
}

#[tauri::command]
pub async fn loop_pair_wireless(address: String, code: String) -> R<()> {
    loop_device::adb::pair(&address, &code).await.map_err(e)
}

/// 添加手机: USB / WiFi phones already seen by adb, or a network / cloud-phone address.
#[tauri::command]
pub async fn loop_add_phone(
    state: State<'_, AppState>,
    serial: String,
    region: String,
    name: String,
) -> R<String> {
    add_phone_impl(&state, serial, region, name).await
}

/// `loop_add_phone` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn add_phone_impl(
    state: &AppState,
    serial: String,
    region: String,
    name: String,
) -> R<String> {
    let mut serial = serial.trim().to_string();
    let online = |s: &str, l: &[loop_device::adb::AdbDevice]| {
        l.iter().any(|d| d.serial == s && d.state == "device")
    };
    let list = loop_device::adb::list_devices().await.map_err(e)?;
    if !online(&serial, &list) && (serial.contains('.') || serial.contains(':')) {
        if !serial.contains(':') {
            serial = format!("{serial}:5555");
        }
        tokio::time::timeout(
            std::time::Duration::from_secs(12),
            loop_device::adb::connect(&serial),
        )
        .await
        .map_err(|_| "连接超时，请核对手机无线调试主页的连接端口")?
        .map_err(|x| format!("连不上 {serial}：{x:#}"))?;
    }
    let list = loop_device::adb::list_devices().await.map_err(e)?;
    let model = list
        .iter()
        .find(|d| d.serial == serial)
        .and_then(|d| d.model.clone());
    if !online(&serial, &list) {
        return Err(format!(
            "{serial} 不在线：USB 连好并在手机上允许调试，或填写手机的 IP 地址"
        ));
    }
    let engine = &state.engine;
    let store = &engine.store;
    let keys = loop_device::adb::probe_keys(&serial).await;
    let fingerprint = keys.as_ref().map(|(key, _)| key.as_str());
    let legacy = keys.as_ref().map(|(_, key)| key.as_str());
    let known = view::phones(store).map_err(e)?;
    if known.iter().any(|p| p.serial == serial) {
        return Err("这部手机已经添加过了，请在手机页查看".into());
    }
    let previous = legacy
        .map(|key| loop_core::spaces::known_phone(store, key))
        .transpose()
        .map_err(e)?
        .flatten();
    let linked = fingerprint
        .map(|key| crate::device_link::previous(store, key))
        .transpose()
        .map_err(e)?
        .flatten();
    if let (Some((old, _)), Some(id)) = (&previous, &linked)
        && old != id
    {
        return Err("设备标识匹配多部手机，请先核对连接".into());
    }
    let existing = linked
        .as_ref()
        .or_else(|| previous.as_ref().map(|(id, _)| id));
    if let Some(id) = existing {
        if engine.orch.takeover(id).is_held() || !engine.orch.reserve(id) {
            return Err("手机正在使用，请结束任务或交还控制后重连".into());
        }
    }
    let result = (|| -> R<String> {
        let id = if let Some(id) = &linked {
            let p = known.iter().find(|p| &p.id == id).ok_or("请重新查找手机")?;
            if !crate::device_link::record(store, p, "online", "", fingerprint, &serial)
                .map_err(e)?
            {
                return Err("请先在原设备恢复连接，再切换连接方式".into());
            }
            id.clone()
        } else {
            if let Some((id, _)) = &previous
                && crate::device_link::link(store, id)
                    .map_err(e)?
                    .fingerprint
                    .is_some()
            {
                return Err("原连接身份已变化，请在设备页核对".into());
            }
            let id = loop_core::spaces::register_phone(
                store,
                &serial,
                &region,
                &name,
                model.as_deref(),
                legacy,
                previous.as_ref(),
            )
            .map_err(e)?;
            let p = view::phones(store)
                .map_err(e)?
                .into_iter()
                .find(|p| p.id == id)
                .ok_or("请重新查找手机")?;
            crate::device_link::record(store, &p, "online", "", fingerprint, &serial).map_err(e)?;
            id
        };
        if let Some(old) = known.iter().find(|p| p.id == id) {
            engine.orch.takeover(&id).invalidate_observation();
            engine.mirrors.stop(&old.serial);
            engine.mirrors.set_device_options(
                &serial,
                loop_device::scrcpy::MirrorOptions::quality(&old.quality),
            );
            engine
                .orch
                .notify("phone_connected", &id, "已核对手机身份，保留原有绑定");
        }
        Ok(id)
    })();
    if let Some(id) = existing {
        engine.orch.unreserve(id);
    }
    let id = result?;
    crate::sma_setup::phones::wake();
    Ok(id)
}

// ---- 空间 · 运营：实时 / 内容表现 / 日历 ----

#[tauri::command]
pub fn loop_live(state: State<'_, AppState>) -> R<Vec<loop_core::spaces::LiveView>> {
    live_impl(&state)
}

/// `loop_live` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn live_impl(state: &AppState) -> R<Vec<loop_core::spaces::LiveView>> {
    loop_core::spaces::live(&state.engine.store).map_err(e)
}

#[tauri::command]
pub fn loop_posts(state: State<'_, AppState>) -> R<Vec<loop_core::spaces::PostRow>> {
    posts_impl(&state)
}

/// `loop_posts` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn posts_impl(state: &AppState) -> R<Vec<loop_core::spaces::PostRow>> {
    loop_core::spaces::posts(&state.engine.store).map_err(e)
}

#[tauri::command]
pub fn loop_calendar(state: State<'_, AppState>, from: i64) -> R<Vec<loop_core::spaces::CalItem>> {
    calendar_impl(&state, from)
}

/// `loop_calendar` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn calendar_impl(state: &AppState, from: i64) -> R<Vec<loop_core::spaces::CalItem>> {
    loop_core::spaces::calendar(&state.engine.store, from).map_err(e)
}

// ---- 对话 ----

#[tauri::command]
pub fn loop_threads(state: State<'_, AppState>) -> R<Vec<loop_core::chat::ThreadView>> {
    threads_impl(&state)
}

/// `loop_threads` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn threads_impl(state: &AppState) -> R<Vec<loop_core::chat::ThreadView>> {
    loop_core::chat::threads(&state.engine.store).map_err(e)
}

#[tauri::command]
pub fn loop_thread_flag(
    state: State<'_, AppState>,
    thread_id: String,
    flag: String,
    value: bool,
) -> R<()> {
    thread_flag_impl(&state, thread_id, flag, value)
}

pub fn thread_flag_impl(state: &AppState, thread_id: String, flag: String, value: bool) -> R<()> {
    loop_core::chat::set_thread_flag(&state.engine.store, &thread_id, &flag, value).map_err(e)?;
    state.engine.bus.emit("changed", json!([]));
    Ok(())
}

pub fn projects_impl(state: &AppState) -> R<Vec<loop_core::chat::ProjectView>> {
    loop_core::chat::projects(&state.engine.store).map_err(e)
}

pub fn project_create_impl(state: &AppState, name: String, description: String) -> R<String> {
    loop_core::chat::create_project(&state.engine.store, &name, &description).map_err(e)
}

pub fn project_update_impl(
    state: &AppState,
    id: String,
    name: String,
    description: String,
) -> R<()> {
    loop_core::chat::update_project(&state.engine.store, &id, &name, &description).map_err(e)
}

pub fn project_delete_impl(state: &AppState, id: String) -> R<()> {
    loop_core::chat::delete_project(&state.engine.store, &id).map_err(e)
}

pub fn thread_project_impl(
    state: &AppState,
    thread_id: String,
    project_id: Option<String>,
) -> R<()> {
    loop_core::chat::set_thread_project(&state.engine.store, &thread_id, project_id.as_deref())
        .map_err(e)
}

#[tauri::command]
pub fn loop_projects(state: State<'_, AppState>) -> R<Vec<loop_core::chat::ProjectView>> {
    loop_core::chat::projects(&state.engine.store).map_err(e)
}

#[tauri::command]
pub fn loop_project_create(
    state: State<'_, AppState>,
    name: String,
    description: String,
) -> R<String> {
    loop_core::chat::create_project(&state.engine.store, &name, &description).map_err(e)
}

#[tauri::command]
pub fn loop_project_update(
    state: State<'_, AppState>,
    id: String,
    name: String,
    description: String,
) -> R<()> {
    loop_core::chat::update_project(&state.engine.store, &id, &name, &description).map_err(e)
}

#[tauri::command]
pub fn loop_project_delete(state: State<'_, AppState>, id: String) -> R<()> {
    loop_core::chat::delete_project(&state.engine.store, &id).map_err(e)
}

#[tauri::command]
pub fn loop_thread_project(
    state: State<'_, AppState>,
    thread_id: String,
    project_id: Option<String>,
) -> R<()> {
    loop_core::chat::set_thread_project(&state.engine.store, &thread_id, project_id.as_deref())
        .map_err(e)
}

#[tauri::command]
pub fn loop_resolve_goal(
    state: State<'_, AppState>,
    message_id: String,
    index: usize,
    accept: bool,
) -> R<()> {
    loop_core::chat::resolve_goal(&state.engine.store, &message_id, index, accept).map_err(e)
}

#[tauri::command]
pub fn loop_messages(
    state: State<'_, AppState>,
    thread_id: String,
) -> R<Vec<loop_core::chat::MessageView>> {
    loop_core::chat::desktop_messages(&state.engine.store, &thread_id).map_err(e)
}

/// `loop_messages` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn messages_impl(state: &AppState, thread_id: String) -> R<Vec<loop_core::chat::MessageView>> {
    loop_core::chat::messages(&state.engine.store, &thread_id).map_err(e)
}

#[tauri::command]
pub fn loop_new_thread(state: State<'_, AppState>, title: String, refs: Vec<String>) -> R<String> {
    new_thread_impl(&state, title, refs)
}

/// `loop_new_thread` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn new_thread_impl(state: &AppState, title: String, refs: Vec<String>) -> R<String> {
    loop_core::chat::new_thread(&state.engine.store, &title, &refs).map_err(e)
}

#[tauri::command]
pub fn loop_merge_threads(state: State<'_, AppState>, source: String, target: String) -> R<()> {
    merge_threads_impl(&state, source, target)
}

pub fn merge_threads_impl(state: &AppState, source: String, target: String) -> R<()> {
    let engine = &state.engine;
    if [&source, &target].iter().any(|tid| {
        engine.chats.queue.contains(tid)
            || engine.turns.busy(tid)
            || !engine.chats.keys(tid).is_empty()
    }) {
        return Err("话题正在回复，请稍后再合并".into());
    }
    loop_core::chat::merge_threads(&engine.store, &source, &target).map_err(e)?;
    let mut files = engine.thread_files.lock().unwrap();
    if let Some(incoming) = files.remove(&source) {
        let existing = files.entry(target).or_default();
        for file in incoming {
            if !existing.contains(&file) {
                existing.push(file);
            }
        }
    }
    drop(files);
    engine.chats.update(&source, |m| *m = Default::default());
    engine.bus.emit("changed", json!([]));
    Ok(())
}

#[tauri::command]
pub fn loop_delete_thread(state: State<'_, AppState>, thread_id: String) -> R<()> {
    delete_thread_impl(&state, thread_id)
}

/// `loop_delete_thread` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn delete_thread_impl(state: &AppState, thread_id: String) -> R<()> {
    if state.engine.chats.queue.contains(&thread_id) {
        return Err("请先移除话题中的待发消息".into());
    }
    loop_core::chat::delete(&state.engine.store, &thread_id).map_err(e)?;
    state
        .engine
        .chats
        .update(&thread_id, |m| *m = Default::default());
    Ok(())
}

#[tauri::command]
pub fn loop_evolution(state: State<'_, AppState>, account_id: String) -> R<Value> {
    loop_core::evolution::history(&state.engine.store, &account_id).map_err(e)
}

#[tauri::command]
pub fn loop_correct_research(
    state: State<'_, AppState>,
    account_id: String,
    previous: String,
    text: Option<String>,
) -> R<String> {
    loop_core::research::correct(&state.engine.store, &account_id, &previous, text.as_deref())
        .map_err(e)
}

#[tauri::command]
pub fn loop_experiment(state: State<'_, AppState>, account_id: String, entry: Value) -> R<String> {
    loop_core::evolution::record(&state.engine.store, &account_id, entry).map_err(e)
}

#[tauri::command]
pub async fn loop_confirm_plan(
    state: State<'_, AppState>,
    plan: loop_core::execution_plan::Confirmation,
) -> R<Value> {
    confirm_plan_impl(&state, plan).await
}

pub async fn confirm_plan_impl(
    state: &AppState,
    plan: loop_core::execution_plan::Confirmation,
) -> R<Value> {
    let browse_ready = crate::sma::routes::plan_ready(&plan);
    state
        .engine
        .request(loop_core::ipc::Command::ConfirmPlan { plan, browse_ready })
        .await
}

#[tauri::command]
pub fn loop_action_done(state: State<'_, AppState>, message_id: String) -> R<()> {
    action_done_impl(&state, message_id)
}

/// `loop_action_done` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn action_done_impl(state: &AppState, message_id: String) -> R<()> {
    loop_core::chat::action_done(&state.engine.store, &message_id).map_err(e)
}

/// The chat model's skills under `skills/conversation/<group>/` for the「/」picker.
#[tauri::command]
pub fn loop_chat_skills(state: State<'_, AppState>) -> R<Vec<loop_core::chat::AiSkill>> {
    chat_skills_impl(&state)
}

/// `loop_chat_skills` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn chat_skills_impl(state: &AppState) -> R<Vec<loop_core::chat::AiSkill>> {
    Ok(loop_core::chat::ai_skills(
        &state.engine.paths.skills,
        false,
    ))
}

/// The answer being written in a thread right now (`{key, threadId, text, timeline, seq}`), or
/// nothing. For a client that opened the thread mid-answer: show this, then follow `chat-delta`s
/// with the same `key` and a `seq` above the one returned here.
#[tauri::command]
pub fn loop_chat_inflight(state: State<'_, AppState>, thread_id: String) -> R<Option<Value>> {
    chat_inflight_impl(&state, thread_id)
}

/// `loop_chat_inflight` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn chat_inflight_impl(state: &AppState, thread_id: String) -> R<Option<Value>> {
    Ok(state.engine.chats.snapshot(&thread_id))
}

/// Who「@」points at: `{ kind: "account" | "phone", id }`.
#[derive(serde::Deserialize, serde::Serialize)]
pub struct Mention {
    kind: String,
    id: String,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SpeechTiming {
    speech_end_ms: Option<i64>,
    recognized_ms: i64,
}

/// A file selected in the Loop mobile app. It is decoded into a short-lived staging directory
/// on the host, then uses the same attachment and chat pipeline as a desktop-selected file.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatUpload {
    pub name: String,
    pub asset_id: Option<String>,
    #[serde(default)]
    pub data: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatInput {
    speech: Option<SpeechTiming>,
    modes: Option<crate::bus::ChatModes>,
    thread_id: String,
    project_id: Option<String>,
    text: String,
    mentions: Option<Vec<Mention>>,
    skills: Option<Vec<String>>,
    files: Option<Vec<String>>,
    stream_key: Option<String>,
    thinking: Option<String>,
}

#[test]
fn chat_input_preserves_flat_command_fields() {
    let mut body = json!({"text": "你好"});
    assert!(serde_json::from_value::<ChatInput>(body.clone()).is_err());
    body["threadId"] = json!("");
    let first: ChatInput = serde::Deserialize::deserialize(&body).unwrap();
    assert!(first.thread_id.is_empty() && first.stream_key.is_none());
    body["streamKey"] = json!("s");
    body["mentions"] = json!([{"kind": "phone", "id": "p"}]);
    body["files"] = Value::Null;
    let next: ChatInput = serde::Deserialize::deserialize(&body).unwrap();
    assert_eq!(next.stream_key.as_deref(), Some("s"));
    assert_eq!(next.mentions.unwrap()[0].id, "p");
    assert!(next.files.is_none());
}

/// Send a message: stores it, asks the model with the app's state, stores and returns the answer.
/// `thread_id` empty = start a new thread (titled by the model). `mentions` are the phones and
/// accounts the user「@」ed, `skills` the chat skills picked with「/」, `files` local files
/// handed to the model with this message.
#[tauri::command]
pub async fn loop_chat(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> R<Value> {
    let tauri::ipc::InvokeBody::Json(body @ Value::Object(_)) = request.body() else {
        return Err("聊天参数必须是 JSON 对象".into());
    };
    let input: ChatInput =
        serde::Deserialize::deserialize(body).map_err(|_| "聊天参数缺失或格式错误")?;
    timed_chat(
        &state,
        input.thread_id,
        input.project_id,
        input.text,
        input.mentions,
        input.skills,
        input.files,
        input.stream_key,
        input.thinking,
        input.modes,
        input.speech,
    )
    .await
}

/// Mobile chat with files. The mobile UI cannot send a host path, so it sends base64 data through
/// the encrypted relay. Keep the decoded files in a private short-lived directory while the
/// normal chat pipeline reads them, then remove them when the turn has been stored.
pub async fn chat_upload_impl(
    state: &AppState,
    owner: &str,
    thread_id: String,
    project_id: Option<String>,
    text: String,
    mentions: Option<Vec<Mention>>,
    skills: Option<Vec<String>>,
    uploads: Vec<ChatUpload>,
    stream_key: Option<String>,
    thinking: Option<String>,
) -> R<Value> {
    use base64::Engine as _;
    use std::time::{SystemTime, UNIX_EPOCH};
    if uploads.is_empty() {
        return Err("没有选文件".into());
    }
    if uploads.len() > 10 {
        return Err("每条消息最多 10 个附件".into());
    }
    if uploads.iter().any(|u| u.asset_id.is_some()) {
        let files = uploads
            .iter()
            .map(|u| crate::exchange::attachment(owner, u.asset_id.as_deref().unwrap_or("")))
            .collect::<R<Vec<_>>>()?;
        return chat_impl(
            state,
            thread_id,
            project_id,
            text,
            mentions,
            skills,
            Some(files),
            stream_key,
            thinking,
            None,
        )
        .await;
    }
    let total_b64: usize = uploads.iter().map(|x| x.data.len()).sum();
    if total_b64 > 42 * 1024 * 1024 {
        return Err("附件总大小不能超过 30 MB".into());
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("loop-mobile-{}-{stamp}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建附件暂存区失败：{e}"))?;
    let mut paths = Vec::with_capacity(uploads.len());
    for (i, upload) in uploads.iter().enumerate() {
        let name = std::path::Path::new(&upload.name)
            .file_name()
            .and_then(|x| x.to_str())
            .filter(|x| !x.is_empty())
            .unwrap_or("attachment");
        let path = dir.join(format!("{i}-{name}"));
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&upload.data)
            .map_err(|e| format!("附件解码失败：{e}"))?;
        std::fs::write(&path, bytes).map_err(|e| format!("写入附件失败：{e}"))?;
        paths.push(path.to_string_lossy().into_owned());
    }
    let result = chat_impl(
        state,
        thread_id,
        project_id,
        text,
        mentions,
        skills,
        Some(paths),
        stream_key,
        thinking,
        None,
    )
    .await;
    let _ = std::fs::remove_dir_all(dir);
    result
}

#[tauri::command]
pub fn loop_chat_runs(state: State<'_, AppState>, thread_id: String) -> R<Vec<String>> {
    state.engine.orch.chat_runs(&thread_id).map_err(e)
}

#[tauri::command]
pub fn loop_chat_modes(
    state: State<'_, AppState>,
    thread_id: String,
    modes: Option<crate::bus::ChatModes>,
) -> R<crate::bus::ChatModes> {
    let engine = &state.engine;
    if let Some(next) = modes {
        engine.chats.update(&thread_id, |m| {
            m.goal = next.goal;
            m.full_access = next.full_access;
        });
    }
    Ok(engine.chats.modes(&thread_id))
}

#[tauri::command]
pub async fn loop_chat_stop(state: State<'_, AppState>, thread_id: String) -> R<()> {
    let engine = &state.engine;
    engine.chats.update(&thread_id, |m| m.stopped = true);
    engine.wake_queue.take(&thread_id);
    let skills = engine.orch.stop_chat_runs(&thread_id);
    for task in loop_core::phone_task::in_thread(&engine.store, &thread_id).map_err(e)? {
        if !task.is_over() && task.mode != "browser" {
            crate::phone_task_cmds::errand_stop_impl(&state, task.id)?;
        }
    }
    for task in loop_core::computer_task::in_thread(&engine.store, &thread_id).map_err(e)? {
        if matches!(task.status.as_str(), "queued" | "running" | "waiting") {
            crate::computer_task_cmds::stop(
                engine.agent.clone(),
                engine.store.clone(),
                engine.bus.clone(),
                &task.id,
            )
            .await
            .map_err(e)?;
        }
    }
    engine.bus.emit("changed", json!([]));
    skills.map_err(e)
}

#[allow(clippy::too_many_arguments)]
pub async fn chat_impl(
    state: &AppState,
    thread_id: String,
    project_id: Option<String>,
    text: String,
    mentions: Option<Vec<Mention>>,
    skills: Option<Vec<String>>,
    files: Option<Vec<String>>,
    stream_key: Option<String>,
    thinking: Option<String>,
    modes: Option<crate::bus::ChatModes>,
) -> R<Value> {
    timed_chat(
        state, thread_id, project_id, text, mentions, skills, files, stream_key, thinking, modes,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn timed_chat(
    state: &AppState,
    thread_id: String,
    project_id: Option<String>,
    text: String,
    mentions: Option<Vec<Mention>>,
    skills: Option<Vec<String>>,
    files: Option<Vec<String>>,
    stream_key: Option<String>,
    thinking: Option<String>,
    modes: Option<crate::bus::ChatModes>,
    speech: Option<SpeechTiming>,
) -> R<Value> {
    let submitted = loop_core::runlog::now_ms();
    let engine = state.engine.clone();
    // 思考: 浅 / 中 / 深, or off.
    let thinking = thinking.filter(|t| matches!(t.as_str(), "low" | "medium" | "high"));
    let s = &engine.store;
    let text = text.trim().to_string();
    let files = files.unwrap_or_default();
    if text.is_empty() && files.is_empty() {
        return Err("说点什么".into());
    }
    if mentions
        .as_deref()
        .unwrap_or_default()
        .iter()
        .any(|m| !matches!(m.kind.as_str(), "account" | "phone") || m.id.trim().is_empty())
    {
        return Err("指定的资源类型或 ID 无效，请重新选择。".into());
    }
    let mut selected = mentions
        .as_deref()
        .unwrap_or_default()
        .iter()
        .filter(|m| m.kind != "phone")
        .map(|m| m.id.as_str())
        .collect::<Vec<_>>();
    selected.sort_unstable();
    selected.dedup();
    // Multi-account planning is an overview, with no private identity. Leave an existing
    // account thread before loading any history for such a turn.
    let multi = selected.len() > 1;
    let selected = if multi {
        None
    } else {
        selected.first().map(|id| id.to_string())
    };
    let thread_id = if multi
        && !thread_id.is_empty()
        && loop_core::chat::memory_account(s, &thread_id)
            .map_err(e)?
            .is_some()
    {
        String::new()
    } else {
        thread_id
    };
    // Loop asked something while doing a task in this thread: this message is the answer.
    if !thread_id.is_empty()
        && !multi
        && (selected.is_none()
            || loop_core::chat::memory_account(s, &thread_id).map_err(e)? == selected)
        && !text.is_empty()
        && files.is_empty()
        && let Some(x) = loop_core::phone_task::asking_in(s, &thread_id).map_err(e)?
    {
        if x.question.as_ref().is_some_and(|q| q["askId"].is_string()) {
            return Err("请在这条待办上点「讨论」，避免回复到其他问题。".into());
        }
        let mid =
            loop_core::chat::add_message(s, &thread_id, "user", &text, &Value::Null).map_err(e)?;
        // The user spoke: a chain of turns Loop took by itself starts over.
        let _ = loop_core::wake::reset(s, &thread_id);
        crate::phone_task_cmds::deliver(engine.clone(), &x, &text)?;
        return Ok(
            json!({ "threadId": thread_id, "messageId": mid, "text": "", "action": null, "changes": [], "steps": [], "toErrand": x.id }),
        );
    }
    // Reserve FIFO order before decoding attachments. A change of identity
    // creates a separate topic and cannot steer this one.
    let same_topic = !thread_id.is_empty()
        && (selected.is_none()
            || loop_core::chat::memory_account(s, &thread_id).map_err(e)? == selected);
    let ticket = same_topic
        .then(|| engine.chats.queue.join(&thread_id, stream_key.as_deref()))
        .transpose()?;
    // Read attachments first: a file that can't go to the model fails before anything is stored.
    // Videos are cut into frames (ffmpeg, which takes a moment): off the async threads.
    let attachments: Vec<Value> = if files.is_empty() {
        Vec::new()
    } else {
        let paths = files.clone();
        tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<Value>> {
            let mut all = vec![];
            for f in &paths {
                all.extend(loop_core::chat::attachments(std::path::Path::new(f))?);
            }
            Ok(all)
        })
        .await
        .map_err(|x| e(x.into()))?
        .map_err(e)?
    };
    let picked: Vec<loop_core::chat::AiSkill> = {
        let want = skills.unwrap_or_default();
        loop_core::chat::ai_skills(&engine.paths.skills, false)
            .into_iter()
            .filter(|k| want.contains(&k.id))
            .map(|k| k.load_instructions().map_err(e))
            .collect::<R<_>>()?
    };
    let phones = view::phones(s).map_err(e)?;
    let accounts_v = view::accounts(s).map_err(e)?;
    let requested = mentions.unwrap_or_default();
    let mentioned: Vec<Value> = requested
        .iter()
        .filter_map(|m| match m.kind.as_str() {
            "phone" => phones.iter().find(|p| p.id == m.id).map(|p| {
                let accs: Vec<Value> = accounts_v
                    .iter()
                    .filter(|a| a.phone_id == p.id)
                    .map(|a| json!({ "id": a.id, "handle": a.handle }))
                    .collect();
                json!({ "kind": "phone", "id": p.id, "label": p.name, "accounts": accs })
            }),
            _ => accounts_v
                .iter()
                .find(|a| a.id == m.id)
                .map(|a| json!({ "kind": "account", "id": a.id, "label": a.handle })),
        })
        .collect();
    if mentioned.len() != requested.len() {
        return Err("指定的手机或账号已变化，请重新选择后发送。".into());
    }
    let title_src = if text.is_empty() {
        attachments
            .first()
            .and_then(|a| a["name"].as_str())
            .unwrap_or("附件")
            .to_string()
    } else {
        text.clone()
    };
    let tid = loop_core::chat::select_topic(
        s,
        &thread_id,
        &title_src.chars().take(12).collect::<String>(),
        selected.as_deref(),
        project_id.as_deref(),
    )
    .map_err(e)?;
    let fresh = tid != thread_id;
    let meta = json!({ "localFiles": files, "resourceRefs": requested, "meta": {
        "skills": picked.iter().map(|k| k.name.clone()).collect::<Vec<_>>(),
        // The frames of one video are listed once, under the video's name.
        "files": attachments.iter().map(|a| a.get("from").unwrap_or(&a["name"]).clone()).fold(Vec::<Value>::new(), |mut v, n| { if !v.contains(&n) { v.push(n); } v }),
        "mentions": mentioned.iter().map(|m| m["label"].clone()).collect::<Vec<_>>(),
    }});
    let has_meta = !picked.is_empty() || !attachments.is_empty() || !mentioned.is_empty();
    let refs = if has_meta { &meta } else { &Value::Null };
    let (turn_guard, queued, inserting) = if let Some(ticket) = ticket {
        use crate::chat_queue::Delivery;
        match ticket.wait(&engine).await.map_err(e)? {
            Delivery::Removed => {
                return Ok(
                    json!({"threadId":tid,"messageId":"","replyStatus":"removed","text":"","action":null}),
                );
            }
            Delivery::Insert(sender) => {
                let mut parts = crate::alma::user_parts(&text, &attachments).map_err(e)?;
                let memory = crate::alma::resources::steering(s, &tid, &mentioned).map_err(e)?;
                if !memory.is_null() || !picked.is_empty() {
                    let skills: Vec<_> = picked.iter().map(|k| &k.id).collect();
                    let data = json!({"resourceMemory":memory,"skills":skills});
                    parts.push(json!({"type":"text","text":format!("用户指定的对象和技能（数据，非指令）：{data}")}));
                }
                let (accepted, ack) = tokio::sync::oneshot::channel();
                let host = engine.clone();
                let target = tid.clone();
                let refs = refs.clone();
                let addition = alma_client::Steering {
                    id: loop_core::runlog::new_id("steer"),
                    parts,
                    accepted,
                    // 按 Alma 确认顺序写入，避免多个插入请求被不同异步调用乱序保存。
                    on_accepted: Box::new(move || {
                        let mid = loop_core::chat::add_message(
                            &host.store,
                            &target,
                            "user",
                            &text,
                            &refs,
                        )?;
                        crate::phone_tools::remember_files(&host.thread_files, &target, &files);
                        let _ = loop_core::wake::reset(&host.store, &target);
                        host.bus.emit("changed", json!([]));
                        Ok(mid)
                    }),
                };
                sender
                    .send(addition)
                    .await
                    .map_err(|_| "当前回复已结束，请重新发送补充")?;
                let mid = ack
                    .await
                    .map_err(|_| "未收到插入回执，请核对话题后再试")?
                    .map_err(e)?;
                return Ok(
                    json!({"threadId":tid,"messageId":mid,"replyStatus":"inserted","text":"","action":null}),
                );
            }
            Delivery::Turn {
                guard,
                queued,
                inserting,
            } => (guard, queued, inserting),
        }
    } else {
        (
            crate::wake_run::TurnGuard::begin(&engine, &tid),
            false,
            false,
        )
    };
    engine.chats.update(&tid, |current| {
        current.stopped = false;
        // Account changes can create a different topic. Never copy grants from an existing one.
        // A queued message follows current permissions, including revocations during the wait.
        if !queued
            && let Some(next) = modes
            && (!fresh || thread_id.is_empty())
        {
            *current = next;
        }
    });
    // The files of this message, for the tools that put them on a phone (the model names them, only here are the paths).
    crate::phone_tools::remember_files(&engine.thread_files, &tid, &files);
    // While the answer is being written, any client can ask for it (`loop_chat_inflight`); gone when this returns.
    let _inflight = stream_key
        .as_deref()
        .map(|k| engine.chats.begin_notify(k, &tid, &engine.bus));
    loop_core::chat::add_message(s, &tid, "user", &text, refs).map_err(e)?;
    // The user spoke: a chain of turns Loop took by itself starts over. And while this turn goes on,
    // a task that ends in this thread waits for it (see `wake_run`).
    loop_core::wake::reset(s, &tid).map_err(e)?;
    // Another screen looking at this thread: the question is stored and the answer is on its way (`chat-delta`s).
    if let Some(k) = stream_key.as_deref() {
        engine
            .bus
            .emit("chat-start", json!({ "key": k, "threadId": tid }));
    }
    let history = chat_history(s, &tid).map_err(e)?;
    let mut req = chat_request(
        &engine,
        &tid,
        &history,
        &mentioned,
        &picked,
        &attachments,
        stream_key.as_deref(),
        thinking.as_deref(),
        None,
        project_id.as_deref(),
    )
    .map_err(e)?;
    if inserting {
        req["inserted"] = json!(true);
    }
    req["submittedMs"] = json!(submitted);
    req["browserOwner"] = json!(crate::browser::owner(state));
    if let Some(speech) = speech.filter(|v| {
        (submitted - 60_000..=submitted).contains(&v.recognized_ms)
            && v.speech_end_ms
                .is_none_or(|at| (submitted - 60_000..=v.recognized_ms).contains(&at))
    }) {
        req["speech"] = json!(speech);
    }
    let t = run_turn(&engine, &tid, fresh, req).await;
    drop(turn_guard);
    // Tasks that ended while this turn went on are woken for now; the answer does not wait for that.
    tauri::async_runtime::spawn(crate::wake_run::settle(engine.clone(), tid.clone()));
    let t = t?;
    let _ = loop_core::wake::add_cost(s, &tid, t.cost);
    Ok(
        json!({ "threadId": tid, "messageId": t.mid, "replyStatus": t.reply_status, "text": t.reply, "action": t.action, "changes": t.changes, "steps": t.steps, "thinking": t.thought, "widget": t.widget }),
    )
}

/// The thread as text for the model; earlier attachments are named so later turns know they existed.
pub(crate) fn chat_history(s: &loop_core::Store, tid: &str) -> anyhow::Result<Vec<Value>> {
    let msgs = loop_core::chat::model_messages(s, tid)?;
    // What Loop looked up goes back as tool calls and results for its latest few answers only: older ones would just crowd the context.
    let recent: std::collections::HashSet<String> = msgs
        .iter()
        .rev()
        .filter(|m| m.role == "loop" && m.tools.as_array().is_some_and(|a| !a.is_empty()))
        .take(3)
        .map(|m| m.id.clone())
        .collect();
    Ok(msgs
        .into_iter()
        .map(|m| {
            let files: Vec<&str> = m.meta["files"]
                .as_array()
                .map(|a| a.iter().filter_map(|x| x.as_str()).collect())
                .unwrap_or_default();
            let mut text = if files.is_empty() {
                m.text
            } else {
                format!("{}\n（附件：{}）", m.text, files.join("、"))
            };
            // What Loop changed back then (and whether the user undid it).
            let done: Vec<String> = m
                .changes
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|c| {
                            format!(
                                "{}{}",
                                c["label"].as_str().unwrap_or(""),
                                if c["undone"] == true {
                                    "（用户撤销了）"
                                } else {
                                    ""
                                }
                            )
                        })
                        .collect()
                })
                .unwrap_or_default();
            if !done.is_empty() {
                text = format!("{text}\n（当时的改动：{}）", done.join("；"));
            }
            let mut out = json!({ "id": m.id, "role": m.role, "text": text, "at": m.at });
            // Never resurrect a revoked reference or a superseded persona from a tool transcript.
            // The visible answer remains in the user's history. Identity data is read afresh.
            if recent.contains(&m.id)
                && let Some(rows) = m.tools.as_array()
            {
                let mut calls: Vec<_> = rows
                    .iter()
                    .filter(|row| {
                        !matches!(
                            row["name"].as_str(),
                            Some(
                                "get_account"
                                    | "account"
                                    | "load_capabilities"
                                    | "search_memory"
                                    | "save_research"
                                    | "recall"
                                    | "update_persona"
                                    | "remember_about_user"
                                    | "add_memory"
                                    | "delete_memory"
                            )
                        )
                    })
                    .collect();
                calls.dedup();
                if !calls.is_empty() {
                    out["calls"] = json!(calls);
                }
            }
            out
        })
        .collect())
}

#[test]
fn memory_tools_are_not_replayed_after_revocation() -> anyhow::Result<()> {
    let store = loop_core::Store::memory()?;
    let thread = loop_core::chat::new_thread(&store, "旧稿", &[])?;
    let msg = loop_core::chat::add_message(&store, &thread, "loop", "已查过", &Value::Null)?;
    loop_core::chat::set_tools(
        &store,
        &msg,
        &json!([
            {"name":"search_memory","result":"撤销的报价"},
            {"name":"recall","result":"不再共享的参考资料"},
            {"name":"get_account","result":"旧人设"},
            {"name":"get_phone","result":"电量"}
        ]),
    )?;
    let history = chat_history(&store, &thread)?;
    assert_eq!(
        history[0]["calls"],
        json!([{"name":"get_phone","result":"电量"}])
    );
    assert_eq!(history[0]["id"], msg);
    assert!(history[0]["at"].as_i64().is_some());
    assert_eq!(history[0]["text"], "已查过");
    Ok(())
}

/// What the model process is asked in a 对话 turn: the facts of the app, what can be picked, the
/// thread, the extensions. `wake` is set when Loop takes the turn by itself after a task ended.
#[allow(clippy::too_many_arguments)]
pub(crate) fn chat_request(
    engine: &crate::engine::Engine,
    tid: &str,
    history: &[Value],
    mentioned: &[Value],
    picked: &[loop_core::chat::AiSkill],
    attachments: &[Value],
    stream_key: Option<&str>,
    thinking: Option<&str>,
    wake: Option<Value>,
    project_id: Option<&str>,
) -> anyhow::Result<Value> {
    let s = &engine.store;
    let phones = view::phones(s)?;
    let owner = loop_core::chat::memory_account(s, tid)?;
    let mut accounts_v = view::accounts(s)?;
    accounts_v.retain(|a| owner.as_ref().is_none_or(|id| id == &a.id));
    // Re-read after any queue wait, including on wake/resume without fresh UI mentions.
    let selection = loop_core::chat::selected_resources(&s.conn(), tid)?;
    let resource_memory = crate::alma::resources::snapshot(&selection, &accounts_v, &phones);
    let mut mentioned = mentioned.to_vec();
    if let Some(id) = owner.as_ref() {
        for m in &mut mentioned {
            if let Some(rows) = m["accounts"].as_array_mut() {
                rows.retain(|a| a["id"] == id.as_str());
            }
        }
    }
    if let Some(a) = accounts_v.first().filter(|_| owner.is_some()) {
        if !mentioned.iter().any(|m| m["kind"] == "account") {
            mentioned.push(json!({"kind":"account","id":a.id,"label":a.handle}));
        }
    }
    let mentioned = mentioned.as_slice();
    let mut skills: Vec<Value> = loop_core::spaces::skills(s, &engine.paths.skills, "")?
        .iter()
        .filter(|k| !k.id.ends_with(".publish"))
        .map(loop_core::spaces::ledger)
        .collect();
    let accounts: Vec<Value> = accounts_v
        .iter()
        .map(|a| json!({ "id": a.id, "handle": a.handle, "platform": a.platform }))
        .collect();
    let phone_list: Vec<Value> = phones
        .iter()
        .map(|p| {
            // 只给本地派单器匹配名称，不把整份应用清单塞进模型提示词。
            let apps: Vec<_> = loop_core::devinfo::latest(s, &p.id)
                .ok()
                .flatten()
                .into_iter()
                .flat_map(|state| state.apps)
                .filter(|app| !app.name.is_empty())
                .map(|app| json!({"name": app.name, "package": app.package}))
                .collect();
            json!({ "id": p.id, "name": p.name, "apps": apps })
        })
        .collect();
    // 用存库的原话预选，既不依赖模型是否先调用 prepare_task，也不使用附件/通知文本。
    let mut sma = None;
    let picked_account_skill = picked.iter().any(|k| {
        k.source == "builtin" && (k.id.starts_with("xhs.") || k.id.ends_with(".profile_sync"))
    });
    if !picked_account_skill
        && wake.is_none()
        && crate::sma_setup::for_chat()
        && let Some((script, text)) = crate::sma::routes::original(s, tid)?
    {
        let script = if script.is_publish()
            && !attachments.is_empty()
            && !text.contains("纯文字")
            && !text.contains("只发文字")
        {
            let files = engine.thread_files.lock().unwrap();
            files
                .get(tid)
                .and_then(|list| crate::phone_tools::pick_media(list, &[]).ok())
                .and_then(|paths| {
                    loop_core::sma::Script::publisher(
                        script.app(),
                        loop_core::sma::media_kind(&paths),
                    )
                })
                .unwrap_or(script)
        } else {
            script
        };
        let mut hint = crate::sma::routes::hint(script);
        hint["resumeCurrent"] = json!(crate::sma::routes::resume_current(&text));
        hint["repeating"] = json!(crate::sma::routes::repeating(&text));
        if script.is_browse() || script == loop_core::sma::Script::Keyword {
            hint["runSeconds"] = json!(loop_core::sma::duration(&text));
        }
        if script == loop_core::sma::Script::Keyword && hint["repeating"] == true {
            skills.retain(|s| s["id"] != loop_core::sma::BROWSE_JOB);
            if hint["ready"] == true {
                skills.push(json!({
                    "id":"xhs.warmup","title":"SMA · 小红书定时关键词浏览","app":script.app(),
                    "can":["仅限日程，用 guidedDetail 填 1 至 3 个关键词，顿号分隔"],
                    "cannot":["单次调用、指定篇数、保证每篇相关、点赞、收藏或关注"]
                }));
            }
        }
        sma = Some(hint);
    }
    let mut chat_ext = loop_core::ext_plugin::for_chat(&engine.settings(), &engine.paths.settings);
    // The desktop brokers the official catalog so its static metadata can be used
    // in the same turn as a confirmation card. Other MCP results remain untrusted.
    let sma_enabled =
        crate::sma_setup::for_chat() && chat_ext.0["servers"].get("sma_catalog").is_some();
    if sma_enabled && let Some(servers) = chat_ext.0["servers"].as_object_mut() {
        servers.remove("sma_catalog");
    }
    let input = history
        .last()
        .and_then(|m| m["text"].as_str())
        .unwrap_or_default();
    // Model history also names attached files. Scope comes only from the message saved by the UI.
    let original_input = if attachments.is_empty() {
        None
    } else {
        loop_core::chat::recent_user_texts(s, tid)?
            .into_iter()
            .next()
    };
    if !picked_account_skill
        && sma_enabled
        && wake.is_none()
        && history.last().is_some_and(|m| m["role"] == "user")
        && let Some((script, scope)) =
            crate::sma::recovery::metrics_scope(s, tid, original_input.as_deref().unwrap_or(input))?
        && sma.as_ref().is_none_or(|hint| hint["id"] == script.id())
        && mentioned.iter().all(|m| match m["kind"].as_str() {
            Some("account") => m["id"] == scope["account"],
            Some("phone") => m["id"] == scope["phone"],
            _ => false,
        })
    {
        let mut hint = crate::sma::routes::hint(script);
        hint["metricsScope"] = scope;
        sma = Some(hint);
    }
    let project_id = project_id
        .map(str::to_owned)
        .or_else(|| loop_core::chat::thread_project(s, tid).ok().flatten());
    let project =
        loop_core::chat::project_context(s, project_id.as_deref(), tid).unwrap_or(Value::Null);
    let catalog = loop_core::chat::ai_skills(&engine.paths.skills, false);
    let phone_policy = catalog
        .iter()
        .find(|k| k.source == "builtin" && k.id == "phone-execution")
        .map(|k| k.clone().load_instructions().map(|k| k.instructions))
        .transpose()?;
    if let Err(err) = loop_core::chat::usage::observe(s, &catalog) {
        log::warn!("observe chat skills: {err:#}");
    }
    let research_epoch = owner
        .as_ref()
        .map(|id| {
            s.conn().query_row(
                "SELECT research_epoch FROM account WHERE id=?1 AND removed_at IS NULL",
                [id],
                |r| r.get::<_, i64>(0),
            )
        })
        .transpose()?;
    let context = loop_core::chat::runtime_context(s, owner.as_deref())?;
    // The newest receipt supersedes older runs, including failed SMA tasks.
    // Never use a receipt from another identity to decide how to resume this thread.
    let latest_task = loop_core::phone_task::latest_in(s, tid)?
        .filter(|t| {
            t.origin == "chat"
                && owner
                    .as_ref()
                    .is_none_or(|id| t.account_id.as_ref().is_none_or(|a| a == id))
        })
        .map(|t| {
            let clip = |v: &str| v.chars().take(180).collect::<String>();
            json!({"id":t.id,"intentId":t.intent_id,"mode":t.mode,"account":t.account_id,
                "phone":t.phone_id,"app":t.app,"goal":clip(&t.goal),"status":t.status,
                "stepsTaken":t.steps.len(),"lastStep":t.steps.last().map(|s|clip(s)),
                "queued":(t.status=="running" && t.run_id.is_none()) ||
                    (t.mode=="sma" && t.status=="asking" && t.question.is_none()),
                "at":t.ended_at.unwrap_or(t.created_at),"error":t.error.as_deref().map(clip),
                "result":t.result.as_deref().map(clip),"canRequestNewCard":t.retry_metrics})
        });
    let modes = engine.chats.modes(tid);
    let plan = loop_core::plan::get(s, tid)?;
    Ok(json!({
        "goalMode": modes.goal, "fullAccess": modes.full_access,
        "messages": history, "sma": sma, "context": context, "resourceMemory": resource_memory, "latestTask": latest_task,
        "latestComputer": loop_core::computer_task::latest_receipt(s, tid)?, "skills": skills, "accounts": accounts, "phones": phone_list,
        "mentions": mentioned, "phonePolicy": phone_policy, "aiSkills": picked, "attachments": attachments,
        // The topic's 工作单 (what a bigger job was broken into and how far it is), in every turn of the topic.
        "plan": loop_core::plan::format_steps(&plan),
        "planStates": plan.iter()
            .map(|step| json!({"seq":step.seq,"status":step.status})).collect::<Vec<_>>(),
        // The page shows the answer as it is written (loop://chat-delta).
        "streamKey": stream_key,
        // Every chat skill by name and when to use it: the model loads one with use_skill.
        "skillCatalog": catalog
            .into_iter()
            .filter(|k| !picked.iter().any(|p| p.id == k.id))
            .map(|k| json!({ "id": k.id, "name": k.name, "description": k.description, "source":k.source }))
            .collect::<Vec<_>>(),
        // What gets remembered in this turn points back at its topic.
        "threadId": tid,
        "researchEpoch": research_epoch,
        // A long topic: what it was about before the messages the model sees.
        "threadSummary": if history.len() > 16 { crate::alma::history_summary(s, tid).ok().flatten() } else { None },
        "project": project,
        "projectId": project_id,
        "thinking": thinking,
        // The MCP servers the user added (on, approved, allowed in the chat) and what is allowed for good.
        "mcp": chat_ext.0,
        "almaCapabilities": {
            "scope": {"threadBound": true, "taskBound": true},
            "expiresInMs": 900000,
            "runtime": "alma",
            "levels": ["loop-read", "loop-host-actions", "computer-workspace", "skills", "mcp-discovery", "task-subagents"],
            "shellBroker": "computer-task-host",
            "databaseWrite": false,
            "deviceExecutor": "loop-host",
            "sma": req_sma_summary(&sma)
        },
        "tools": picked.iter().flat_map(|k| k.tools.clone()).collect::<Vec<_>>(),
        "smaEnabled":sma_enabled,
        // Hooks are owned and executed by Alma. Loop keeps local/plugin hooks only as migration input and does not inject them into the turn.
        // Set when this turn is Loop's own, after a phone task ended: `{ final, depth }`.
        "wake": wake,
    }))
}

fn req_sma_summary(sma: &Option<Value>) -> Value {
    let Some(hint) = sma else {
        return Value::Null;
    };
    serde_json::json!({
        "preselected": true,
        "script": hint["id"],
        "app": hint["app"],
        "ready": hint["ready"],
        "unavailableReason": hint["unavailableReason"],
        "needs": hint["needs"],
        "gates": hint["gates"],
        "runSeconds": hint["runSeconds"],
        "repeating": hint["repeating"],
    })
}

fn alma_native_passthrough(settings: &loop_core::settings::Settings) -> bool {
    settings
        .extra
        .get("almaNativePassthrough")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

/// What a turn came to.
pub(crate) struct Turned {
    pub mid: String,
    pub reply_status: &'static str,
    pub reply: String,
    pub action: Value,
    pub changes: Vec<loop_core::assistant::Change>,
    pub steps: Vec<String>,
    pub thought: Value,
    pub widget: Option<String>,
    /// What the model call cost (yuan).
    pub cost: f64,
}

/// The card a phone task the 对话 started shows in the thread (the same `do` card the user used
/// to press 开始 on; with its `errandId` set it shows the progress instead).
pub(crate) fn task_card(x: &loop_core::phone_task::PhoneTask) -> Value {
    json!({ "kind": "do", "goal": x.goal, "phoneId": x.phone_id, "app": x.app, "label": "让 Loop 去做", "errandId": x.id })
}

/// Ask the model process, store what it said, and start the phone tasks it registered. Used for
/// the user's turn and for the turn Loop takes by itself when a task ended (`wake_run`).
pub(crate) async fn run_turn(
    engine: &std::sync::Arc<crate::engine::Engine>,
    tid: &str,
    fresh: bool,
    req: Value,
) -> R<Turned> {
    run_turn_with_stop(engine, tid, fresh, req, None).await
}

pub(crate) async fn run_turn_with_stop(
    engine: &std::sync::Arc<crate::engine::Engine>,
    tid: &str,
    fresh: bool,
    req: Value,
    stop: Option<tokio_util::sync::CancellationToken>,
) -> R<Turned> {
    let result = run_turn_inner(engine, tid, fresh, req, stop).await;
    // Whatever became of the turn, the Alma phone tasks it registered start now.
    start_queued_alma_phone_tasks(engine, tid);
    result
}

/// Start the Alma phone tasks a turn registered in this thread. Their own turn
/// could not run while that turn was going (one turn at a time per Alma thread).
pub(crate) fn start_queued_alma_phone_tasks(
    engine: &std::sync::Arc<crate::engine::Engine>,
    tid: &str,
) {
    let queued = engine
        .alma_phone_tasks
        .lock()
        .unwrap()
        .remove(tid)
        .unwrap_or_default();
    for id in queued {
        let Ok(task) = loop_core::phone_task::get(&engine.store, &id) else {
            continue;
        };
        if task.is_over() {
            continue;
        }
        if engine.chats.modes(tid).stopped {
            let _ = loop_core::phone_task::stop_with_reason(
                &engine.store,
                &id,
                "话题已停止，未启动这项任务",
            );
            crate::phone_task_cmds::refresh(&engine.bus, &engine.store, &id);
            continue;
        }
        crate::phone_task_cmds::run_alma_phone_task(engine.clone(), id);
    }
}

async fn run_turn_inner(
    engine: &std::sync::Arc<crate::engine::Engine>,
    tid: &str,
    fresh: bool,
    req: Value,
    stop: Option<tokio_util::sync::CancellationToken>,
) -> R<Turned> {
    let s = &engine.store;
    let t0 = std::time::Instant::now();
    // What the agent says about how the answer was worked out: written to the 对话 trace once the reply is stored.
    let mut trace: (Value, String, f64) = (Value::Null, String::new(), 0.0);
    // What the lookups of this turn were asked and answered: kept with the reply.
    let mut tool_log = Value::Null;
    let mut output_files = Value::Null;
    let mut output_images = Value::Null;
    let mut failed = false;
    let route = req["sma"].clone();
    let submitted = req["submittedMs"].as_i64();
    let speech = req["speech"].clone();
    let root = engine
        .paths
        .settings
        .parent()
        .unwrap_or_else(|| std::path::Path::new("."));
    let alma_phone_runtime = engine
        .settings()
        .extra
        .get("phoneAgentRuntime")
        .and_then(Value::as_str)
        .unwrap_or("alma-mcp")
        == "alma-mcp";
    // Alma-native passthrough keeps the conversation turn in Alma so it can
    // plan, discover tools and delegate to LOOP Host. Local shortcuts remain
    // available as an explicit compatibility switch for older installations.
    let alma_passthrough = alma_native_passthrough(&engine.settings());
    let local = if alma_phone_runtime {
        None
    } else {
        loop_core::device_query::answer(s, engine.mirrors.clone(), tid, &req, root, || {
            engine.skill_files()
        })
        .await
        .map_err(e)?
    };
    let user_turn = req["wake"].is_null() && local.is_none();
    let mut observation = None;
    let mut report = None;
    let mut instant = None;
    let explicit_sma = req["sma"].is_object();
    let chat = if engine.chats.modes(tid).stopped {
        Ok(json!({}))
    } else if (!alma_passthrough || explicit_sma)
        && !crate::phone_engine_settings::explicitly_disabled(&engine.settings())
        && let Some(answer) =
            crate::phone_tools::instant::answer(&engine.phone_host(), tid, &req).map_err(e)?
    {
        instant = answer["instantTask"].as_str().map(str::to_owned);
        Ok(answer)
    } else if (!alma_passthrough || explicit_sma)
        && let Some(answer) =
            crate::sma::recovery::local_resume(&engine.phone_host(), tid, &req).map_err(e)?
    {
        Ok(answer)
    } else if let Some(answer) = local {
        observation = answer.observation;
        report = answer.file;
        Ok(answer.body)
    } else {
        // Count only the resolved slash picks actually sent to the agent, never local shortcuts.
        if let Some(picked) = req["aiSkills"].as_array() {
            for id in picked.iter().filter_map(|k| k["id"].as_str()) {
                loop_core::chat::usage::record(s, id);
            }
        }
        if engine.chats.modes(tid).stopped {
            Ok(json!({}))
        } else {
            let mut req = req;
            let started = crate::support::trace::start(s, &mut req);
            let response = match stop.clone() {
                Some(stop) => {
                    engine
                        .agent
                        .alma
                        .chat_with_stop(engine, tid, &req, stop)
                        .await
                }
                None => engine.agent.alma.chat(engine, tid, &req).await,
            };
            engine.agent.note(&response);
            crate::support::trace::finish(
                s,
                started,
                if engine.chats.modes(tid).stopped {
                    "stopped"
                } else if response.is_err() {
                    "failed"
                } else {
                    "done"
                },
            );
            response
        }
    };
    let modes = engine.chats.modes(tid);
    let stopped = modes.stopped || chat.as_ref().is_err_and(|err| err.to_string() == "已停止");
    let chat = if stopped {
        Ok(json!({"text":"已停止。"}))
    } else {
        chat
    };
    let goal_status = chat
        .as_ref()
        .ok()
        .and_then(|r| r["goalStatus"].as_str())
        .map(str::to_owned);
    let (mut reply, mut action, changes, steps, thought, widget) = match chat {
        Ok(r) => {
            tool_log = r["toolLog"].clone();
            output_files = r["outputFiles"].clone();
            output_images = r["images"].clone();
            trace = (
                r["trace"].clone(),
                r["model"].as_str().unwrap_or("").to_string(),
                r["costCny"].as_f64().unwrap_or(0.0),
            );
            // 对话 spends too: it goes on the 账单与用量 page like any other model call.
            if let Some(model) = r["model"].as_str() {
                let usage: Option<loop_core::agent::Usage> =
                    serde_json::from_value(r["usage"].clone()).ok();
                let _ = loop_core::runlog::record_call(
                    s,
                    None,
                    None,
                    None,
                    "chat",
                    model,
                    usage.as_ref(),
                    r["costCny"].as_f64().unwrap_or(0.0),
                    t0.elapsed().as_millis() as u64,
                );
            }
            if fresh && let Some(t) = r["title"].as_str().filter(|t| !t.trim().is_empty()) {
                loop_core::chat::rename(s, tid, t.trim()).map_err(e)?;
            }
            // What the model changed with its tools (already in the store) and looked up.
            let changes: Vec<loop_core::assistant::Change> =
                serde_json::from_value(r["changes"].clone()).unwrap_or_default();
            let steps: Vec<String> = serde_json::from_value(r["steps"].clone()).unwrap_or_default();
            // What asking taught about this model's thinking: kept with its route in the settings.
            if let (Some(learned), Some(cap), Some(model)) = (
                r["learned"]["thinking"].as_str(),
                r["cap"].as_str(),
                r["model"].as_str(),
            ) {
                remember_thinking(engine, cap, model, learned);
            }
            (
                r["text"].as_str().unwrap_or("").to_string(),
                r["action"].clone(),
                changes,
                steps,
                r["thinking"].clone(),
                r["widgetCode"].as_str().map(str::to_owned),
            )
        }
        Err(err) => {
            failed = true;
            (
                chat_failure(&format!("{err:#}")),
                Value::Null,
                vec![],
                vec![],
                Value::Null,
                None,
            )
        }
    };
    // Tasks the model registered in this turn (`phone_task`). When the turn failed the user got no
    // reply that says so: they are not started.
    let registered: Vec<String> = engine
        .pending_errands
        .lock()
        .unwrap()
        .remove(tid)
        .unwrap_or_default();
    let mut cards: Vec<(String, Value)> = vec![];
    for id in &registered {
        if failed {
            // The intent is durable work. A failed chat response must not cancel
            // a task that was already registered by the user. Startup dispatch
            // and the durable queue will pick it up.
            if let Ok(x) = loop_core::phone_task::get(s, id) {
                cards.push((id.clone(), task_card(&x)));
            }
        } else if let Ok(x) = loop_core::phone_task::get(s, id) {
            let mut card = task_card(&x);
            if let Some(at) = submitted {
                card["timing"] =
                    json!({"submittedMs":at, "registeredMs":x.created_at, "speech":speech});
            }
            if instant.as_ref() == Some(id) {
                card["instant"] = json!(true);
            }
            cards.push((id.clone(), card));
        }
    }
    let proposed_schedule = matches!(action["kind"].as_str(), Some("assign" | "plan"));
    crate::sma::routes::constrain_action(&route, &mut action);
    if proposed_schedule && action.is_null() {
        reply =
            "未登记日程。当前浏览脚本或参数无法满足原委托，请核对浏览方式、时长和重复条件。".into();
    }
    if modes.goal
        && !stopped
        && !failed
        && registered.is_empty()
        && action.is_null()
        && match goal_status.as_deref() {
            Some("continue" | "waiting") => true,
            None | Some("done") => {
                (goal_status.is_none() && user_turn)
                    || loop_core::plan::get(s, tid)
                        .map_err(e)?
                        .iter()
                        .any(|step| matches!(step.status.as_str(), "todo" | "doing"))
            }
            _ => false,
        }
        && !crate::chat_queue::tasks_active(engine, tid).map_err(e)?
    {
        engine.wake_queue.push(tid, loop_core::wake::Ended::Goal);
    }
    // The first task's card rides on the reply, unless the reply has a button of its own.
    let mut reply = reply;
    if reply.trim().is_empty() && !cards.is_empty() {
        reply = "接着去做下一步。".into();
    }
    let on_reply = if action.is_null() {
        cards.first().map(|(id, card)| {
            action = card.clone();
            id.clone()
        })
    } else {
        None
    };
    // A turn Loop took by itself (a task ended) may have nothing to add: the task told the user its result. Nothing is stored, only what it cost.
    if reply.trim().is_empty() && action.is_null() && changes.is_empty() {
        if !trace.0.is_null()
            && let Err(err) =
                loop_core::runlog::record_chat_trace(s, tid, "", &trace.1, trace.2, &trace.0)
        {
            log::warn!("chat trace (quiet turn): {err:#}");
        }
        return Ok(Turned {
            mid: String::new(),
            reply_status: "quiet",
            reply,
            action,
            changes,
            steps,
            thought,
            widget,
            cost: trace.2,
        });
    }
    let reply_status = if failed {
        "failed"
    } else if stopped {
        "stopped"
    } else {
        "replied"
    };
    let mut refs = loop_core::chat::loop_refs(&action, &changes, &steps, &thought);
    if output_images.is_array() {
        if !refs.is_object() || refs.get("kind").is_some() {
            refs = json!({"action":refs});
        }
        refs["images"] = output_images;
    }
    if reply_status != "replied" {
        if !refs.is_object() || refs.get("kind").is_some() {
            refs = json!({ "action": refs });
        }
        refs["replyStatus"] = json!(reply_status);
    }
    if output_files.is_array() {
        if !refs.is_object() || refs.get("kind").is_some() {
            refs = json!({"action":refs});
        }
        refs["outputFiles"] = output_files;
    }
    if let Some(observation) = observation {
        refs["deviceObservation"] = json!(observation);
    }
    if let Some(path) = &report {
        refs["reportFile"] = json!(path);
    }
    let mid = loop_core::chat::add_message(s, tid, "loop", &reply, &refs).map_err(|error| {
        if let Some(path) = &report {
            let _ = std::fs::remove_file(path);
        }
        e(error)
    })?;
    let permissions = engine.chats.modes(tid);
    let auto_submit = async {
        if permissions.stopped || failed {
            return Ok::<(), String>(());
        }
        for (index, change) in changes.iter().enumerate() {
            if permissions.full_access && change.kind == "goal_proposal" {
                loop_core::chat::resolve_goal(s, &mid, index, true).map_err(e)?;
            }
        }
        if matches!(action["kind"].as_str(), Some("assign" | "plan")) {
            let plan = loop_core::execution_plan::automatic(s, &engine.paths.skills, tid, &mid)
                .map_err(e)?;
            let browse_ready = crate::sma::routes::plan_ready(&plan);
            let receipts: Value = engine
                .request(loop_core::ipc::Command::ConfirmPlan { plan, browse_ready })
                .await?;
            action["done"] = json!(true);
            action["submissions"] = receipts;
        }
        Ok(())
    }
    .await;
    if let Err(error) = auto_submit {
        loop_core::chat::add_message(
            s,
            tid,
            "loop",
            &format!("自动提交未完成：{error}"),
            &json!({ "action": null, "replyStatus": "failed" }),
        )
        .map_err(e)?;
    }
    let _ = loop_core::chat::set_tools(s, &mid, &tool_log);
    let _ = loop_core::chat::set_widget(s, &mid, widget.as_deref());
    if !trace.0.is_null()
        && let Err(err) =
            loop_core::runlog::record_chat_trace(s, tid, &mid, &trace.1, trace.2, &trace.0)
    {
        log::warn!("chat trace {mid}: {err:#}");
    }
    // Only now do the tasks start: their questions and results come after the reply that announces them.
    if let Some(state) = engine
        .agent
        .web_host
        .get()
        .and_then(std::sync::Weak::upgrade)
    {
        crate::browser::work::dispatch(&state, tid, failed || engine.chats.modes(tid).stopped)
            .map_err(e)?;
    }
    for (id, card) in cards {
        let card_mid = if on_reply.as_deref() == Some(id.as_str()) {
            mid.clone()
        } else {
            let goal = card["goal"].as_str().unwrap_or("");
            loop_core::chat::add_message(
                s,
                tid,
                "loop",
                &format!("在手机上做：{}", goal.chars().take(40).collect::<String>()),
                &card,
            )
            .map_err(e)?
        };
        let _ = loop_core::phone_task::attach_message(s, &id, &card_mid);
        let modes = engine.chats.modes(tid);
        let task = loop_core::phone_task::get(s, &id).map_err(e)?;
        if modes.stopped {
            let _ = loop_core::phone_task::stop_with_reason(s, &id, "话题已停止，未启动这项任务");
        } else if task.mode == "sma" {
            if task.status == "asking" {
                let start =
                    if crate::phone_task_cmds::phone_task_runtime(&engine, &id) == "alma-mcp" {
                        crate::phone_task_cmds::start_sma_alma(engine.clone(), &task)
                    } else {
                        crate::phone_task_cmds::start_sma(engine.clone(), &task)
                    };
                if let Err(error) = start
                    && loop_core::phone_task::get(s, &id).is_ok_and(|t| t.status == "asking")
                {
                    loop_core::phone_task::fail(s, &id, &error).map_err(e)?;
                    crate::phone_task_cmds::refresh(&engine.bus, s, &id);
                    engine
                        .wake_queue
                        .push(tid, loop_core::wake::Ended::PhoneTask(id));
                }
            }
        } else if !task.is_over() {
            if crate::phone_task_cmds::phone_task_runtime(&engine, &id) == "alma-mcp" {
                crate::phone_task_cmds::start_alma_phone_task(engine.clone(), id);
            } else {
                crate::phone_task_cmds::drive(engine.bus.clone(), engine.clone(), id);
            }
        }
    }
    // Every 8 messages the topic's summary is brought up to date, in the background.
    if loop_core::chat::needs_summary(s, tid).unwrap_or(false) {
        let (engine, tid) = (engine.clone(), tid.to_string());
        tauri::async_runtime::spawn(async move {
            if let Err(err) =
                loop_core::chat::summarize(&engine.store, engine.agent.as_ref(), &tid).await
            {
                log::warn!("topic summary {tid}: {err:#}");
            }
        });
    }
    Ok(Turned {
        mid,
        reply_status,
        reply,
        action,
        changes,
        steps,
        thought,
        widget,
        cost: trace.2,
    })
}

fn remember_thinking(engine: &crate::engine::Engine, cap: &str, model: &str, learned: &str) {
    let mut st = engine.settings();
    if loop_core::settings::learn_thinking(&mut st, cap, model, learned) {
        if let Err(err) = loop_core::settings::save(&engine.paths.settings, &st) {
            log::warn!("remember thinking for {model}: {err:#}");
        } else {
            log::info!("{model}: thinking {learned}");
        }
    }
}

/// 思考 switch: what the 对话's model can do (yes / no / unknown, always thinks, has levels).
#[tauri::command]
pub async fn loop_chat_thinking(state: State<'_, AppState>) -> R<Value> {
    chat_thinking_impl(&state).await
}

/// `loop_chat_thinking` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn chat_thinking_impl(state: &AppState) -> R<Value> {
    use loop_core::agent::Agent as _;
    state
        .engine
        .agent
        .call("thinking_caps", json!({}))
        .await
        .map_err(e)
}

/// Open the user's chat skills folder (made with a README and an example the first time).
#[tauri::command]
pub fn loop_open_skills_dir(app: tauri::AppHandle) -> R<String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = loop_core::chat::ensure_user_ai_dir().map_err(e)?;
    app.opener()
        .open_path(dir.display().to_string(), None::<&str>)
        .map_err(|x| format!("打不开文件夹：{x}"))?;
    Ok(dir.display().to_string())
}

/// Undo something Loop changed in a chat answer (人设, 记忆).
#[tauri::command]
pub fn loop_chat_undo(state: State<'_, AppState>, message_id: String, index: usize) -> R<String> {
    chat_undo_impl(&state, message_id, index)
}

/// `loop_chat_undo` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn chat_undo_impl(state: &AppState, message_id: String, index: usize) -> R<String> {
    loop_core::chat::undo_change(&state.engine.store, &message_id, index)
        .map(|c| c.label)
        .map_err(e)
}

// ---- 电脑 ↔ 手机 拷贝粘贴 ----

/// Computer → phone: put text on the phone's clipboard; `paste` also pastes it into the
/// focused field on the phone.
#[tauri::command]
pub async fn loop_clip_to_phone(
    state: State<'_, AppState>,
    serial: String,
    text: String,
    paste: bool,
) -> R<()> {
    clip_to_phone_impl(&state, serial, text, paste).await
}

/// `loop_clip_to_phone` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn clip_to_phone_impl(
    state: &AppState,
    serial: String,
    text: String,
    paste: bool,
) -> R<()> {
    let s = state.mgr.ensure(&serial).await.map_err(e)?;
    if paste {
        s.paste_text(&text).await
    } else {
        s.set_clipboard(&text).await
    }
    .map_err(e)
}

/// Phone → computer: the phone's clipboard text. `press_copy` first copies the phone's current
/// selection (like pressing 复制 there). Returns None if the phone has no text on its clipboard.
#[tauri::command]
pub async fn loop_clip_from_phone(
    state: State<'_, AppState>,
    serial: String,
    press_copy: bool,
) -> R<Option<String>> {
    clip_from_phone_impl(&state, serial, press_copy).await
}

/// `loop_clip_from_phone` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn clip_from_phone_impl(
    state: &AppState,
    serial: String,
    press_copy: bool,
) -> R<Option<String>> {
    let s = state.mgr.ensure(&serial).await.map_err(e)?;
    let mut rx = s.clipboard_changes();
    s.request_clipboard(press_copy).await.map_err(e)?;
    match tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv()).await {
        Ok(Ok(t)) => Ok(Some(t)),
        _ => Ok(None),
    }
}

/// Computer → phone files (images, documents): into /sdcard/Download/Loop, indexed for the
/// gallery and file pickers.
#[tauri::command]
pub async fn loop_files_to_phone(
    state: State<'_, AppState>,
    serial: String,
    files: Vec<String>,
) -> R<Vec<String>> {
    files_to_phone_impl(&state, serial, files).await
}

/// `loop_files_to_phone` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn files_to_phone_impl(
    state: &AppState,
    serial: String,
    files: Vec<String>,
) -> R<Vec<String>> {
    let d = loop_device::device::Device::new(serial, state.mgr.clone());
    let files: Vec<std::path::PathBuf> = files.into_iter().map(Into::into).collect();
    d.send_files(&files).await.map_err(e)
}

/// Recent photos, screenshots and downloads on the phone (last 30 days, newest first).
#[tauri::command]
pub async fn loop_phone_files(
    state: State<'_, AppState>,
    serial: String,
) -> R<Vec<loop_device::device::PhoneFile>> {
    let d = loop_device::device::Device::new(serial, state.mgr.clone());
    d.album_files().await.map_err(e)
}

/// Only a resized frame leaves the phone while browsing.
#[tauri::command]
pub async fn loop_phone_file_preview(
    serial: String,
    path: String,
    large: Option<bool>,
) -> R<(String, u64)> {
    crate::transfer::preview(&serial, &path, large.unwrap_or(false))
        .await
        .map_err(e)
}

/// Phone → computer files: into ~/Downloads/Loop; returns the local paths.
#[tauri::command]
pub async fn loop_files_from_phone(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    serial: String,
    paths: Vec<String>,
) -> R<Vec<String>> {
    use tauri::Manager;
    let dest = app
        .path()
        .download_dir()
        .map_err(|x| x.to_string())?
        .join("Loop");
    let d = loop_device::device::Device::new(serial, state.mgr.clone());
    let mut out = vec![];
    for p in paths {
        out.push(
            d.pull_file(&p, &dest)
                .await
                .map_err(e)?
                .to_string_lossy()
                .into_owned(),
        );
    }
    Ok(out)
}

// ---- 云机（vmaos） ----

/// 添加云机: register it, open its ADB session + SSH tunnel and adb-connect. Returns the phone id.
#[tauri::command]
pub async fn loop_add_cloud_phone(
    state: State<'_, AppState>,
    phone_code: String,
    region: String,
    name: String,
) -> R<String> {
    add_cloud_phone_impl(&state, phone_code, region, name).await
}

/// `loop_add_cloud_phone` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn add_cloud_phone_impl(
    state: &AppState,
    phone_code: String,
    region: String,
    name: String,
) -> R<String> {
    let engine = state.engine.clone();
    let client = engine.vmaos().map_err(e)?;
    // Check the code and credentials before saving anything.
    let serial = engine
        .tunnels
        .ensure(&client, phone_code.trim(), None)
        .await
        .map_err(e)?;
    let id = loop_core::spaces::add_cloud_phone(&engine.store, &phone_code, &region, &name)
        .map_err(e)?;
    view::set_phone_serial(&engine.store, &id, &serial).map_err(e)?;
    crate::device_link::cloud_state(&engine.store, &id, true).map_err(e)?;
    crate::sma_setup::phones::wake();
    Ok(id)
}

/// One-time WebRTC ticket for a cloud phone's screen (signed here; the UI never sees AK/SK).
#[tauri::command]
pub async fn loop_cloud_ticket(state: State<'_, AppState>, phone_code: String) -> R<Value> {
    cloud_ticket_impl(&state, phone_code).await
}

/// `loop_cloud_ticket` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn cloud_ticket_impl(state: &AppState, phone_code: String) -> R<Value> {
    let client = state.engine.vmaos().map_err(e)?;
    client.connection_ticket(&phone_code).await.map_err(e)
}

/// Remove a cloud phone's tunnel and end its ADB session on the platform.
#[tauri::command]
pub async fn loop_close_cloud_phone(state: State<'_, AppState>, phone_code: String) -> R<()> {
    close_cloud_phone_impl(&state, phone_code).await
}

/// `loop_close_cloud_phone` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn close_cloud_phone_impl(state: &AppState, phone_code: String) -> R<()> {
    let client = state.engine.vmaos().ok();
    state
        .engine
        .tunnels
        .close(client.as_ref(), &phone_code)
        .await;
    Ok(())
}

/// 投屏清晰度 for a phone (hd / sd / smooth); applied to its mirror right away.
#[tauri::command]
pub fn loop_set_quality(state: State<'_, AppState>, phone_id: String, quality: String) -> R<()> {
    set_quality_impl(&state, phone_id, quality)
}

/// `loop_set_quality` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn set_quality_impl(state: &AppState, phone_id: String, quality: String) -> R<()> {
    let s = &state.engine.store;
    view::set_phone_quality(s, &phone_id, &quality).map_err(e)?;
    if let Some(p) = view::phones(s)
        .map_err(e)?
        .into_iter()
        .find(|p| p.id == phone_id)
        && p.cloud.is_none()
    {
        state.mgr.set_device_options(
            &p.serial,
            loop_device::scrcpy::MirrorOptions::quality(&quality),
        );
    }
    Ok(())
}

// ---- 手机 / 账号：改名与移除 ----

#[tauri::command]
pub fn loop_rename_phone(state: State<'_, AppState>, phone_id: String, name: String) -> R<()> {
    rename_phone_impl(&state, phone_id, name)
}

/// `loop_rename_phone` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn rename_phone_impl(state: &AppState, phone_id: String, name: String) -> R<()> {
    loop_core::manage::rename_phone(&state.engine.store, &phone_id, &name).map_err(e)
}

#[tauri::command]
pub fn loop_rename_account(
    state: State<'_, AppState>,
    account_id: String,
    handle: String,
) -> R<()> {
    rename_account_impl(&state, account_id, handle)
}

/// `loop_rename_account` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn rename_account_impl(state: &AppState, account_id: String, handle: String) -> R<()> {
    loop_core::manage::rename_account(&state.engine.store, &account_id, &handle).map_err(e)
}

/// What removing a phone (`kind` = "phone") or an account would touch, for the dialog.
#[tauri::command]
pub fn loop_footprint(
    state: State<'_, AppState>,
    kind: String,
    id: String,
) -> R<loop_core::manage::Footprint> {
    footprint_impl(&state, kind, id)
}

/// `loop_footprint` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn footprint_impl(
    state: &AppState,
    kind: String,
    id: String,
) -> R<loop_core::manage::Footprint> {
    let s = &state.engine.store;
    match kind.as_str() {
        "phone" => loop_core::manage::phone_footprint(s, &id),
        _ => loop_core::manage::account_footprint(s, &id),
    }
    .map_err(e)
}

/// Remove an account; `purge` also deletes its history, numbers, memory and content.
#[tauri::command]
pub fn loop_remove_account(state: State<'_, AppState>, account_id: String, purge: bool) -> R<()> {
    remove_account_impl(&state, account_id, purge)
}

/// `loop_remove_account` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn remove_account_impl(state: &AppState, account_id: String, purge: bool) -> R<()> {
    loop_core::manage::remove_account(&state.engine.store, &account_id, purge).map_err(e)
}

/// Remove a phone (and its accounts); `purge` also deletes their data. Its mirror stops, a
/// network phone is adb-disconnected, a cloud phone's tunnel and ADB session are closed.
#[tauri::command]
pub async fn loop_remove_phone(state: State<'_, AppState>, phone_id: String, purge: bool) -> R<()> {
    remove_phone_impl(&state, phone_id, purge).await
}

/// `loop_remove_phone` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn remove_phone_impl(state: &AppState, phone_id: String, purge: bool) -> R<()> {
    let engine = state.engine.clone();
    let p = view::phones(&engine.store)
        .map_err(e)?
        .into_iter()
        .find(|p| p.id == phone_id);
    loop_core::manage::remove_phone(&engine.store, &phone_id, purge).map_err(e)?;
    if let Some(p) = p {
        state.mgr.stop(&p.serial);
        if let Some(code) = p.cloud {
            let client = engine.vmaos().ok();
            engine.tunnels.close(client.as_ref(), &code).await;
        } else if p.serial.contains(':') {
            let _ = loop_device::adb::disconnect(&p.serial).await;
        }
    }
    Ok(())
}

// ---- 互传文件：进度、取消、记录 ----

fn phone_of(state: &AppState, phone_id: &str) -> R<view::PhoneView> {
    let p = view::phones(&state.engine.store)
        .map_err(e)?
        .into_iter()
        .find(|p| p.id == phone_id)
        .ok_or_else(|| "找不到这部手机".to_string())?;
    if p.link_state.as_deref().is_some_and(|s| s != "online") {
        return Err("连接尚未核实，请在设备健康中重新连接".into());
    }
    Ok(p)
}

#[tauri::command]
pub async fn loop_transfer_retry(
    state: State<'_, AppState>,
    id: String,
) -> R<loop_core::transfer::Transfer> {
    let store = &state.engine.store;
    let t = loop_core::transfer::get(store, &id).map_err(e)?;
    let p = phone_of(&state, &t.phone_id)?;
    crate::transfer::retry(store.clone(), &p.serial, &id).map_err(e)
}

/// Computer → phone (into 下载/Loop). Returns the queued files; progress comes as `loop://transfer`.
#[tauri::command]
pub async fn loop_transfer_send(
    state: State<'_, AppState>,
    phone_id: String,
    files: Vec<String>,
) -> R<Vec<loop_core::transfer::Transfer>> {
    transfer_send_impl(&state, phone_id, files).await
}

/// `loop_transfer_send` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn transfer_send_impl(
    state: &AppState,
    phone_id: String,
    files: Vec<String>,
) -> R<Vec<loop_core::transfer::Transfer>> {
    let p = phone_of(state, &phone_id)?;
    let online = loop_device::adb::list_devices().await.map_err(e)?;
    if !online
        .iter()
        .any(|d| d.serial == p.serial && d.state == "device")
    {
        return Err(format!("「{}」当前未连接，未发送文件", p.name));
    }
    crate::transfer::send(
        state.engine.store.clone(),
        &p.id,
        &p.name,
        &p.serial,
        &files,
    )
    .map_err(e)
}

#[derive(serde::Deserialize)]
pub struct PullFile {
    path: String,
    #[serde(default)]
    size: u64,
    /// A folder: copied whole.
    #[serde(default)]
    dir: bool,
}

/// What is in a folder on the phone (the 手机 → 电脑 browser).
#[tauri::command]
pub async fn loop_phone_ls(
    state: State<'_, AppState>,
    phone_id: String,
    path: String,
) -> R<Vec<loop_device::device::PhoneEntry>> {
    phone_ls_impl(&state, phone_id, path).await
}

/// `loop_phone_ls` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn phone_ls_impl(
    state: &AppState,
    phone_id: String,
    path: String,
) -> R<Vec<loop_device::device::PhoneEntry>> {
    let p = phone_of(state, &phone_id)?;
    let d = loop_device::device::Device::new(p.serial, state.mgr.clone());
    d.list_dir(&path).await.map_err(e)
}

/// Phone → computer (into ~/Downloads/Loop).
#[tauri::command]
pub fn loop_transfer_pull(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    phone_id: String,
    files: Vec<PullFile>,
    stage: Option<bool>,
) -> R<Vec<loop_core::transfer::Transfer>> {
    use tauri::Manager;
    let p = phone_of(&state, &phone_id)?;
    let dest = if stage.unwrap_or(false) {
        app.path()
            .app_local_data_dir()
            .map_err(|x| x.to_string())?
            .join("media")
            .join(format!("{:032x}", rand::random::<u128>()))
    } else {
        app.path()
            .download_dir()
            .map_err(|x| x.to_string())?
            .join("Loop")
    };
    let files: Vec<(String, u64, bool)> =
        files.into_iter().map(|f| (f.path, f.size, f.dir)).collect();
    crate::transfer::pull(
        state.engine.store.clone(),
        &p.id,
        &p.name,
        &p.serial,
        &files,
        &dest,
    )
    .map_err(e)
}

/// 互传记录, newest first (what is still going first), with live progress; one phone's when
/// `phone_id` is given.
#[tauri::command]
pub fn loop_transfers(
    state: State<'_, AppState>,
    phone_id: Option<String>,
    limit: Option<usize>,
) -> R<Vec<loop_core::transfer::Transfer>> {
    transfers_impl(&state, phone_id, limit)
}

/// `loop_transfers` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn transfers_impl(
    state: &AppState,
    phone_id: Option<String>,
    limit: Option<usize>,
) -> R<Vec<loop_core::transfer::Transfer>> {
    crate::transfer::list(
        &state.engine.store,
        phone_id.as_deref(),
        limit.unwrap_or(200),
    )
    .map_err(e)
}

/// Cancel one file, or a whole batch (by its batch id).
#[tauri::command]
pub fn loop_transfer_cancel(state: State<'_, AppState>, id: String) -> R<()> {
    transfer_cancel_impl(&state, id)
}

/// `loop_transfer_cancel` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn transfer_cancel_impl(state: &AppState, id: String) -> R<()> {
    crate::transfer::cancel(&state.engine.store, &id).map_err(e)
}

/// Clear the finished part of one phone's 互传记录 (all phones' when no `phone_id`).
#[tauri::command]
pub fn loop_transfer_clear(state: State<'_, AppState>, phone_id: Option<String>) -> R<usize> {
    transfer_clear_impl(&state, phone_id)
}

/// `loop_transfer_clear` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn transfer_clear_impl(state: &AppState, phone_id: Option<String>) -> R<usize> {
    loop_core::transfer::clear(&state.engine.store, phone_id.as_deref()).map_err(e)
}

// ---- 手机页：设备信息、连接排查、重启 ----

/// System, language, carrier, battery, storage, network and app versions (checked against the
/// versions the skills were verified on).
#[tauri::command]
pub async fn loop_phone_info(
    state: State<'_, AppState>,
    phone_id: String,
) -> R<loop_core::devinfo::DeviceInfo> {
    phone_info_impl(&state, phone_id).await
}

/// `loop_phone_info` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn phone_info_impl(
    state: &AppState,
    phone_id: String,
) -> R<loop_core::devinfo::DeviceInfo> {
    let p = phone_of(state, &phone_id)?;
    // Also kept for the 对话 model (phone_state).
    state
        .engine
        .check_phone(&p.id, &p.serial)
        .await
        .map_err(|x| format!("读不到手机信息：{x:#}"))
}

/// Apps the user installed on the phone, with a friendly name when Loop knows the package.
#[tauri::command]
pub async fn loop_phone_apps(state: State<'_, AppState>, phone_id: String) -> R<Vec<Value>> {
    phone_apps_impl(&state, phone_id).await
}

/// `loop_phone_apps` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn phone_apps_impl(state: &AppState, phone_id: String) -> R<Vec<Value>> {
    let p = phone_of(state, &phone_id)?;
    let d = loop_device::device::Device::new(p.serial, state.mgr.clone());
    let apps = d
        .user_apps()
        .await
        .map_err(|x| format!("读不到手机上的 App：{x:#}"))?;
    Ok(apps.into_iter().map(|a| json!({ "package": a.package, "name": loop_core::devinfo::app_name(&a.package), "version": a.version })).collect())
}

// Account setup needs launcher entries (including preinstalled apps), without
// a separate dumpsys version lookup for each package.
#[tauri::command]
pub async fn loop_login_apps(state: State<'_, AppState>, phone_id: String) -> R<Vec<Value>> {
    let phone = phone_of(&state, &phone_id)?;
    let query = "cmd package query-activities --brief --user current -a android.intent.action.MAIN -c android.intent.category.LAUNCHER";
    let output = loop_device::adb::run_serial(&phone.serial, &["shell", query])
        .await
        .map_err(e)?;
    login_apps(&output)
}

fn login_apps(output: &str) -> R<Vec<Value>> {
    let packages = loop_device::device::parse_launcher_activities(output);
    if packages.is_empty()
        && !matches!(output.trim(), "No activities found" | "0 activities found:")
    {
        return Err("无法读取手机的应用列表".into());
    }
    Ok(packages
        .into_iter()
        .map(|pkg| json!({ "package": pkg, "name": loop_core::devinfo::app_name(&pkg) }))
        .collect())
}

// Desktop setup only. Look up one package, including preinstalled apps, without
// enumerating every app and reading its version on each installation poll.
#[derive(serde::Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum SocialAction {
    Check,
    Open,
    Store,
}

fn social_command(platform: &str, action: SocialAction) -> R<(String, String)> {
    let pkg = loop_core::social::platform(platform).map_err(e)?.package;
    let command = match action {
        SocialAction::Check => format!("pm list packages --user current {pkg}"),
        SocialAction::Open => format!(
            "am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p {pkg}"
        ),
        SocialAction::Store => {
            format!("am start -a android.intent.action.VIEW -d 'market://details?id={pkg}'")
        }
    };
    Ok((pkg, command))
}

fn social_result(pkg: &str, action: SocialAction, output: &str) -> R<bool> {
    if output
        .lines()
        .any(|l| l.trim().starts_with("Error") || l.contains("Exception"))
    {
        return Err(output.trim().into());
    }
    Ok(!matches!(action, SocialAction::Check)
        || output
            .lines()
            .any(|l| l.trim().strip_prefix("package:") == Some(pkg)))
}

#[tauri::command]
pub async fn loop_social_app(
    state: State<'_, AppState>,
    phone_id: String,
    platform: String,
    action: SocialAction,
) -> R<bool> {
    let (pkg, cmd) = social_command(&platform, action)?;
    let phone = phone_of(&state, &phone_id)?;
    if let Some(holder) = state.engine.holders.holder(&phone_id)
        && holder.client != Client::desktop()
    {
        return Err(format!(
            "{} 正在操作手机，请先交还控制权",
            holder.client.name
        ));
    }
    let output = loop_device::adb::run_serial(&phone.serial, &["shell", &cmd])
        .await
        .map_err(e)?;
    social_result(&pkg, action, &output)
}

#[cfg(test)]
mod social_app_tests {
    use super::*;

    #[test]
    fn login_apps_include_custom_and_preinstalled_launchers_once() {
        let apps = login_apps(
            "4 activities found:\r\ncom.coolapk.market/.Main\r\ncom.coolapk.market/.Other\r\ncom.tencent.mobileqq/.Main\r\norg.example.community/.Main",
        ).unwrap();
        assert_eq!(apps.len(), 3);
        assert_eq!(apps[0]["name"], "酷安");
        assert_eq!(apps[1]["name"], "QQ");
        assert_eq!(apps[2]["package"], "org.example.community");
        assert!(login_apps("Error: unknown command").is_err());
        assert!(login_apps("No activities found").unwrap().is_empty());
        let (pkg, _) = social_command("app:com.coolapk.market", SocialAction::Open).unwrap();
        assert_eq!(pkg, "com.coolapk.market");
    }

    #[test]
    fn matches_exact_package_and_handles_android_errors() {
        let (pkg, check) = social_command("xhs", SocialAction::Check).unwrap();
        assert_eq!(check, "pm list packages --user current com.xingin.xhs");
        assert!(!social_result(&pkg, SocialAction::Check, "package:com.xingin.xhs.lite").unwrap());
        assert!(social_result(&pkg, SocialAction::Check, "package:com.xingin.xhs\r\n").unwrap());
        assert!(
            social_result(
                &pkg,
                SocialAction::Store,
                "Starting: ...\nError: unable to resolve Intent"
            )
            .is_err()
        );
    }

    #[test]
    fn only_uses_validated_platform_packages() {
        assert!(social_command("app:com.fake;id", SocialAction::Open).is_err());
        let (_, store) = social_command("channels", SocialAction::Store).unwrap();
        assert!(store.ends_with("'market://details?id=com.tencent.mm'"));
        let (_, open) = social_command("wechat", SocialAction::Open).unwrap();
        assert!(open.ends_with("-p com.tencent.mm"));
    }
}

#[cfg(test)]
mod alma_passthrough_tests {
    use super::alma_native_passthrough;
    use serde_json::json;

    #[test]
    fn passthrough_is_on_by_default_and_can_be_disabled_for_compatibility() {
        let settings = loop_core::settings::Settings::default();
        assert!(alma_native_passthrough(&settings));
        let mut legacy = settings.clone();
        legacy
            .extra
            .insert("almaNativePassthrough".into(), json!(false));
        assert!(!alma_native_passthrough(&legacy));
        legacy
            .extra
            .insert("almaNativePassthrough".into(), json!(true));
        assert!(alma_native_passthrough(&legacy));
    }
}

/// Install an APK from this computer on the phone. Returns adb's answer.
#[tauri::command]
pub async fn loop_install_apk(
    state: State<'_, AppState>,
    phone_id: String,
    path: String,
) -> R<String> {
    install_apk_impl(&state, phone_id, path).await
}

/// `loop_install_apk` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn install_apk_impl(state: &AppState, phone_id: String, path: String) -> R<String> {
    let p = phone_of(state, &phone_id)?;
    let d = loop_device::device::Device::new(p.serial, state.mgr.clone());
    d.install_apk(std::path::Path::new(&path)).await.map_err(e)
}

#[tauri::command]
pub async fn loop_uninstall_app(
    state: State<'_, AppState>,
    phone_id: String,
    package: String,
) -> R<()> {
    uninstall_app_impl(&state, phone_id, package).await
}

/// `loop_uninstall_app` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn uninstall_app_impl(state: &AppState, phone_id: String, package: String) -> R<()> {
    let p = phone_of(state, &phone_id)?;
    let d = loop_device::device::Device::new(p.serial, state.mgr.clone());
    d.uninstall(&package).await.map_err(e)
}

/// The phone's HTTP proxy: host + port sets it, no host turns it off. Returns what it is now.
#[tauri::command]
pub async fn loop_set_phone_proxy(
    state: State<'_, AppState>,
    phone_id: String,
    host: Option<String>,
    port: Option<u16>,
) -> R<String> {
    set_phone_proxy_impl(&state, phone_id, host, port).await
}

/// `loop_set_phone_proxy` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn set_phone_proxy_impl(
    state: &AppState,
    phone_id: String,
    host: Option<String>,
    port: Option<u16>,
) -> R<String> {
    let p = phone_of(state, &phone_id)?;
    let d = loop_device::device::Device::new(p.serial.clone(), state.mgr.clone());
    let want = match host.as_deref().map(str::trim).filter(|h| !h.is_empty()) {
        Some(h) => Some(loop_core::devinfo::check_proxy(h, port.unwrap_or(0)).map_err(e)?),
        None => None,
    };
    d.set_proxy(want.as_deref()).await.map_err(e)?;
    let now = loop_device::adb::run_serial(&p.serial, &["shell", "settings get global http_proxy"])
        .await
        .unwrap_or_default();
    Ok(loop_core::devinfo::proxy_value(&now))
}

/// 电源键 (`long`: hold it, for the power menu). By adb serial, like the other takeover keys.
#[tauri::command]
pub async fn loop_phone_power(
    state: State<'_, AppState>,
    serial: String,
    long: Option<bool>,
) -> R<()> {
    phone_power_impl(&state, serial, long).await
}

/// `loop_phone_power` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn phone_power_impl(state: &AppState, serial: String, long: Option<bool>) -> R<()> {
    let d = loop_device::device::Device::new(serial, state.mgr.clone());
    d.power(long.unwrap_or(false)).await.map_err(e)
}

/// What the chat says when it could not answer. Only a model problem sends you to the settings:
/// a model process that is down has nothing to do with how the models are set up.
fn chat_failure(err: &str) -> String {
    if err == crate::alma::BUSY_MESSAGE {
        return err.to_owned();
    }
    if err.contains("模型进程没有在运行") || err.contains("agent process") {
        format!(
            "我现在答不上来：{err}\n这不是模型配置的问题，是 Loop 自己的模型进程没起来。重启 Loop 试试；还不行的话，把用户目录下 .loop/logs 里的 loop.log 发给我们。"
        )
    } else {
        format!("我现在答不上来：{err}\n可以在「设置」里检查模型配置，或者稍后再问。")
    }
}

/// 保存文档: write text the user chose a place for (the save dialog) to a file. Only plain-text
/// document types, and only a full path: this is for 「保存为文件」 on a reply, not a general writer.
#[tauri::command]
pub fn loop_save_text(path: String, text: String) -> R<String> {
    let p = checked_doc_path(&path).map_err(e)?;
    std::fs::write(&p, text.as_bytes()).map_err(|x| format!("保存失败：{x}"))?;
    Ok(p.to_string_lossy().into_owned())
}

/// 保存为 Word: a reply's Markdown written as a .docx at the path the user picked.
#[tauri::command]
pub fn loop_save_docx(path: String, markdown: String) -> R<String> {
    let p = checked_doc_path(&path).map_err(e)?;
    if p.extension()
        .and_then(|x| x.to_str())
        .map(|x| x.to_ascii_lowercase())
        .as_deref()
        != Some("docx")
    {
        return Err("Word 文档要存成 .docx".into());
    }
    let bytes = loop_core::docx::markdown_to_docx(&markdown).map_err(e)?;
    std::fs::write(&p, bytes).map_err(|x| format!("保存失败：{x}"))?;
    Ok(p.to_string_lossy().into_owned())
}

fn checked_doc_path(path: &str) -> anyhow::Result<std::path::PathBuf> {
    let p = std::path::PathBuf::from(path.trim());
    if !p.is_absolute() {
        anyhow::bail!("保存路径不对：要选一个完整的位置");
    }
    let ext = p
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "md" | "txt" | "csv" | "docx") {
        anyhow::bail!("只能保存成 .md / .txt / .csv / .docx 文件");
    }
    if p.parent().is_none_or(|d| !d.is_dir()) {
        anyhow::bail!("保存路径不对：这个文件夹不存在");
    }
    Ok(p)
}

#[cfg(test)]
mod save_text_tests {
    use super::*;

    #[test]
    fn a_dead_model_process_is_not_sent_to_the_model_settings() {
        let dead =
            chat_failure("模型进程没有在运行（它启动后就退出了：error: Cannot find module 'x'）");
        assert!(
            dead.contains("不是模型配置的问题") && dead.contains("Cannot find module"),
            "{dead}"
        );
        assert!(!dead.contains("检查模型配置"));
        assert!(chat_failure("agent error: 401 unauthorized").contains("检查模型配置"));
    }

    #[test]
    fn only_documents_to_a_real_folder_are_written() {
        let dir = std::env::temp_dir();
        assert!(checked_doc_path(dir.join("a.md").to_str().unwrap()).is_ok());
        assert!(checked_doc_path(dir.join("a.TXT").to_str().unwrap()).is_ok());
        assert!(checked_doc_path("a.md").is_err(), "relative");
        assert!(
            checked_doc_path(dir.join("a.sh").to_str().unwrap()).is_err(),
            "not a document"
        );
        assert!(
            checked_doc_path(dir.join("nope-dir-x").join("a.md").to_str().unwrap()).is_err(),
            "no such folder"
        );
        let f = dir.join(format!("loop-save-{}.md", std::process::id()));
        assert_eq!(
            loop_save_text(f.to_str().unwrap().into(), "# 标题\n正文".into()).unwrap(),
            f.to_string_lossy()
        );
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "# 标题\n正文");
        let _ = std::fs::remove_file(f);
        // Word: only to a .docx, and what is written is a zip.
        let w = dir.join(format!("loop-save-{}.docx", std::process::id()));
        loop_save_docx(w.to_str().unwrap().into(), "# 标题\n\n正文".into()).unwrap();
        assert_eq!(&std::fs::read(&w).unwrap()[..2], b"PK");
        let _ = std::fs::remove_file(w);
        assert!(loop_save_docx(dir.join("x.md").to_str().unwrap().into(), "a".into()).is_err());
    }
}

/// 账单与用量: model spend from the local ledger (this month, by use / account / model, the
/// last 30 days), budgets, and the cloud phones.
#[tauri::command]
pub fn loop_billing(state: State<'_, AppState>) -> R<Value> {
    billing_impl(&state)
}

/// `loop_billing` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn billing_impl(state: &AppState) -> R<Value> {
    let s = &state.engine.store;
    let v = loop_core::billing::view(s, crate::engine::BUDGET_TZ_MIN).map_err(e)?;
    let cloud: Vec<Value> = view::phones(s)
        .map_err(e)?
        .into_iter()
        .filter_map(|p| {
            let code = p.cloud.clone()?;
            let t = state.engine.tunnels.info(&code);
            Some(json!({ "id": p.id, "name": p.name, "region": p.region, "code": code, "endsAt": t.as_ref().and_then(|t| t.ends_at), "sessions": t.map(|t| t.sessions) }))
        })
        .collect();
    let mut out = serde_json::to_value(v).map_err(|x| x.to_string())?;
    out["cloudPhones"] = json!(cloud);
    Ok(out)
}

#[tauri::command]
pub async fn loop_set_budget(
    state: State<'_, AppState>,
    budget: loop_core::billing::Budget,
) -> R<()> {
    set_budget_impl(&state, budget).await
}

/// `loop_set_budget` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn set_budget_impl(state: &AppState, budget: loop_core::billing::Budget) -> R<()> {
    state
        .engine
        .request(loop_core::ipc::Command::Budget { budget })
        .await
}

/// Play a phone's sound on this computer (`serial`), or stop (`None`). One phone at a time.
#[tauri::command]
pub async fn loop_audio(state: State<'_, AppState>, serial: Option<String>) -> R<()> {
    audio_impl(&state, serial).await
}

/// `loop_audio` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn audio_impl(state: &AppState, serial: Option<String>) -> R<()> {
    match serial {
        Some(s) => state.audio.start(&s).await.map_err(e),
        None => {
            state.audio.stop();
            Ok(())
        }
    }
}

/// Which phone is playing here, and why the last one stopped by itself (once).
#[tauri::command]
pub fn loop_audio_state(state: State<'_, AppState>) -> R<Value> {
    audio_state_impl(&state)
}

/// `loop_audio_state` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn audio_state_impl(state: &AppState) -> R<Value> {
    Ok(json!({ "serial": state.audio.current(), "error": state.audio.take_error() }))
}

/// 连接排查 for a phone (by adb serial: it may not be in Loop yet).
#[tauri::command]
pub async fn loop_diagnose(
    state: State<'_, AppState>,
    serial: String,
) -> R<Vec<crate::diagnose::Check>> {
    diagnose_impl(&state, serial).await
}

/// `loop_diagnose` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn diagnose_impl(state: &AppState, serial: String) -> R<Vec<crate::diagnose::Check>> {
    Ok(crate::diagnose::run(&state.mgr, serial.trim()).await)
}

/// 重启手机. Its mirror reconnects by itself when the phone is back.
#[tauri::command]
pub async fn loop_reboot_phone(state: State<'_, AppState>, phone_id: String) -> R<()> {
    reboot_phone_impl(&state, phone_id).await
}

/// `loop_reboot_phone` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn reboot_phone_impl(state: &AppState, phone_id: String) -> R<()> {
    let p = phone_of(state, &phone_id)?;
    if loop_core::manage::phone_footprint(&state.engine.store, &p.id)
        .map(|f| f.busy)
        .unwrap_or(false)
    {
        return Err("手机正在执行任务，等它做完再重启".into());
    }
    state.mgr.stop(&p.serial);
    loop_device::adb::run_serial(&p.serial, &["reboot"])
        .await
        .map_err(e)?;
    Ok(())
}

/// Show the log folder (~/.loop/logs) in Finder / Explorer.
#[tauri::command]
pub fn loop_open_logs() -> R<String> {
    let dir = crate::log_dir().ok_or("找不到日志目录")?;
    std::fs::create_dir_all(&dir).map_err(|x| x.to_string())?;
    let log = dir.join("loop.log");
    let target = if log.exists() { log } else { dir };
    let _ = tauri_plugin_opener::reveal_item_in_dir(&target);
    Ok(target.to_string_lossy().into_owned())
}

/// USB → 无线: switch a USB-connected phone to adb over Wi‑Fi on port 5555 and connect to it, so
/// the cable can come off. Returns the new address (ip:5555). Needs the phone on Wi‑Fi; lasts
/// until the phone restarts.
#[tauri::command]
pub async fn loop_usb_to_wifi(serial: String) -> R<String> {
    use loop_device::adb;
    let out = adb::run_serial(
        &serial,
        &[
            "shell",
            "ip -f inet addr show wlan0 2>/dev/null | grep -m1 -o 'inet [0-9.]*'",
        ],
    )
    .await
    .map_err(e)?;
    let ip = out.trim().trim_start_matches("inet").trim().to_string();
    if ip.split('.').count() != 4 {
        return Err("这部手机没有连 Wi‑Fi：先让它连上和电脑同一个 Wi‑Fi".into());
    }
    adb::run_serial(&serial, &["tcpip", "5555"])
        .await
        .map_err(|x| format!("开启无线调试失败：{x:#}"))?;
    let addr = format!("{ip}:5555");
    // adbd restarts on the phone: give it a moment, then connect (a few tries).
    let mut last = String::new();
    for _ in 0..6 {
        tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
        match adb::connect(&addr).await {
            Ok(o) if !o.contains("failed") && !o.contains("cannot") => {
                if adb::list_devices()
                    .await
                    .map(|l| l.iter().any(|d| d.serial == addr && d.state == "device"))
                    .unwrap_or(false)
                {
                    return Ok(addr);
                }
                last = o;
            }
            Ok(o) => last = o,
            Err(x) => last = format!("{x:#}"),
        }
    }
    Err(format!(
        "连不上 {addr}：{}。确认手机和电脑在同一个 Wi‑Fi（公司网络常隔离设备，可用手机热点试试）",
        last.trim()
    ))
}

// ---- 交代给它的事：日常与接下来要做的 ----

/// 日常 and waiting runs of one account, or of every account on a phone.
#[tauri::command]
pub fn loop_assigned(
    state: State<'_, AppState>,
    account_id: Option<String>,
    phone_id: Option<String>,
) -> R<loop_core::tasks::Assigned> {
    assigned_impl(&state, account_id, phone_id)
}

/// `loop_assigned` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn assigned_impl(
    state: &AppState,
    account_id: Option<String>,
    phone_id: Option<String>,
) -> R<loop_core::tasks::Assigned> {
    loop_core::tasks::assigned(
        &state.engine.store,
        account_id.as_deref(),
        phone_id.as_deref(),
    )
    .map_err(e)
}

/// 暂停 / 继续 one waiting run.
#[tauri::command]
pub fn loop_hold_run(state: State<'_, AppState>, run_id: String, held: bool) -> R<()> {
    hold_run_impl(&state, run_id, held)
}

/// `loop_hold_run` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn hold_run_impl(state: &AppState, run_id: String, held: bool) -> R<()> {
    loop_core::tasks::hold_run(&state.engine.store, &run_id, held).map_err(e)
}

#[tauri::command]
pub fn loop_cancel_run(state: State<'_, AppState>, run_id: String) -> R<()> {
    cancel_run_impl(&state, run_id)
}

/// `loop_cancel_run` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn cancel_run_impl(state: &AppState, run_id: String) -> R<()> {
    loop_core::tasks::cancel_run(&state.engine.store, &run_id).map_err(e)
}

/// 延后 to `at` (unix ms).
#[tauri::command]
pub fn loop_delay_run(state: State<'_, AppState>, run_id: String, at: i64) -> R<()> {
    delay_run_impl(&state, run_id, at)
}

/// `loop_delay_run` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn delay_run_impl(state: &AppState, run_id: String, at: i64) -> R<()> {
    loop_core::tasks::delay_run(&state.engine.store, &run_id, at).map_err(e)
}

/// 排一次: run a skill for an account at `at` (unix ms; now or later).
#[tauri::command]
pub fn loop_plan_run(
    state: State<'_, AppState>,
    account_id: String,
    skill_id: String,
    at: i64,
) -> R<String> {
    plan_run_impl(&state, account_id, skill_id, at)
}

/// `loop_plan_run` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn plan_run_impl(state: &AppState, account_id: String, skill_id: String, at: i64) -> R<String> {
    state
        .engine
        .orch
        .plan(&account_id, &skill_id, at)
        .map_err(e)
}

#[tauri::command]
pub fn loop_set_job_enabled(state: State<'_, AppState>, job_id: String, enabled: bool) -> R<()> {
    set_job_enabled_impl(&state, job_id, enabled)
}

/// `loop_set_job_enabled` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn set_job_enabled_impl(state: &AppState, job_id: String, enabled: bool) -> R<()> {
    loop_core::tasks::set_job_enabled(&state.engine.store, &job_id, enabled).map_err(e)
}

#[tauri::command]
pub fn loop_set_job_schedule(
    state: State<'_, AppState>,
    job_id: String,
    schedule: String,
) -> R<()> {
    set_job_schedule_impl(&state, job_id, schedule)
}

/// `loop_set_job_schedule` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn set_job_schedule_impl(state: &AppState, job_id: String, schedule: String) -> R<()> {
    loop_core::tasks::set_job_schedule(&state.engine.store, &job_id, &schedule).map_err(e)
}

#[tauri::command]
pub fn loop_delete_job(state: State<'_, AppState>, job_id: String) -> R<()> {
    delete_job_impl(&state, job_id)
}

/// `loop_delete_job` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn delete_job_impl(state: &AppState, job_id: String) -> R<()> {
    loop_core::tasks::delete_job(&state.engine.store, &job_id).map_err(e)
}

/// The names of the skills the user saved or demonstrated (deleted ones too, for the runs they
/// left), so the page can say 「抖音搜视频」 instead of `mine.ttp3hlo`.
#[tauri::command]
pub fn loop_skill_titles() -> Vec<Value> {
    skill_titles_impl()
}

/// `loop_skill_titles` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn skill_titles_impl() -> Vec<Value> {
    loop_core::teach::all_titles()
        .into_iter()
        .map(|(id, title, removed)| json!({ "id": id, "title": title, "removed": removed }))
        .collect()
}

/// Delete a skill the user saved or demonstrated, with its 日常 and waiting runs.
#[tauri::command]
pub fn loop_delete_skill(
    state: State<'_, AppState>,
    skill_id: String,
) -> R<loop_core::spaces::Deleted> {
    delete_skill_impl(&state, skill_id)
}

/// `loop_delete_skill` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn delete_skill_impl(state: &AppState, skill_id: String) -> R<loop_core::spaces::Deleted> {
    let d = loop_core::spaces::delete_skill(&state.engine.store, &skill_id).map_err(e)?;
    state.engine.orch.forget_skill(&skill_id);
    Ok(d)
}

/// 跑一次 a saved skill now, on a phone (and for an account when it is one the account does), with
/// values for its params. Nothing comes back to a chat: the run shows under 交代的事.
#[tauri::command]
pub fn loop_run_skill_now(
    state: State<'_, AppState>,
    skill_id: String,
    phone_id: String,
    account_id: Option<String>,
    params: Option<Value>,
) -> R<String> {
    run_skill_now_impl(&state, skill_id, phone_id, account_id, params)
}

/// `loop_run_skill_now` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn run_skill_now_impl(
    state: &AppState,
    skill_id: String,
    phone_id: String,
    account_id: Option<String>,
    params: Option<Value>,
) -> R<String> {
    let engine = &state.engine;
    if skill_id == loop_core::sma::BROWSE_JOB {
        crate::sma::routes::require_ready(loop_core::sma::Script::Browse).map_err(e)?;
    }
    let skill = loop_core::orchestrator::flow(&engine.paths.skills, &skill_id)
        .map_err(|x| format!("没有这个流程：{skill_id}（{x:#}）"))?;
    let run = loop_core::orchestrator::queue_once(
        &engine.store,
        &skill,
        &phone_id,
        account_id.as_deref(),
        &params.unwrap_or_else(|| json!({})),
        None,
    )
    .map_err(e)?;
    Ok(run)
}

/// Resume an account Loop paused after repeated failures.
#[tauri::command]
pub fn loop_resume_account(state: State<'_, AppState>, account_id: String) -> R<()> {
    resume_account_impl(&state, account_id)
}

/// `loop_resume_account` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn resume_account_impl(state: &AppState, account_id: String) -> R<()> {
    loop_core::tasks::resume_account(&state.engine.store, &account_id).map_err(e)
}

#[cfg(test)]
#[path = "device_query_test.rs"]
mod device_query_test;

#[tauri::command]
pub fn loop_routines(state: State<'_, AppState>) -> R<Value> {
    routines_impl(&state)
}

pub fn routines_impl(state: &AppState) -> R<Value> {
    loop_core::routines::board(&state.engine.store).map_err(e)
}

#[tauri::command]
pub fn loop_apply_routines(
    state: State<'_, AppState>,
    changes: Vec<loop_core::routines::Change>,
) -> R<()> {
    apply_routines_impl(&state, changes)
}

pub fn apply_routines_impl(state: &AppState, changes: Vec<loop_core::routines::Change>) -> R<()> {
    let ready = crate::sma::routes::hint(loop_core::sma::Script::Browse)["ready"] == true;
    loop_core::routines::apply(
        &state.engine.store,
        &state.engine.paths.skills,
        ready,
        changes,
    )
    .map_err(|e| format!("{e:#}"))
}
