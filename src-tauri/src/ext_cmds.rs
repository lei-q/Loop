//! Commands for managing extensions in 设置: chat skills now; MCP, plugins and hooks join here.
//! Installing is always two steps — preview (what is in it, nothing saved) then commit.

use crate::commands::AppState;
use anyhow::{Context, Result, bail, ensure};
use loop_core::ext_install as ins;
use loop_core::ext_mcp as mcp;
use loop_core::ext_plugin as plug;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tauri::State;

type R<T> = Result<T, String>;
fn e(err: anyhow::Error) -> String {
    format!("{err:#}")
}

/// All chat skills with their switch and full text (for the cards and the detail panel).
#[tauri::command]
pub fn loop_skills_all(
    state: State<'_, AppState>,
    summary_only: Option<bool>,
) -> R<Vec<loop_core::chat::AiSkill>> {
    skills_all_impl(&state, summary_only)
}

/// `loop_skills_all` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn skills_all_impl(
    state: &AppState,
    summary_only: Option<bool>,
) -> R<Vec<loop_core::chat::AiSkill>> {
    let mut skills =
        loop_core::chat::ai_skills_all(&state.engine.paths.skills, !summary_only.unwrap_or(false));
    if let Err(err) = loop_core::chat::usage::populate(&state.engine.store, &mut skills) {
        log::warn!("load chat skill usage: {err:#}");
    }
    Ok(skills)
}

#[tauri::command]
pub fn loop_skill_set_enabled(id: String, enabled: bool) -> R<()> {
    skill_set_enabled_impl(id, enabled)
}

/// `loop_skill_set_enabled` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn skill_set_enabled_impl(id: String, enabled: bool) -> R<()> {
    loop_core::chat::set_skill_enabled(&id, enabled).map_err(e)
}

/// Delete one of the user's own skills. The bundled ones can only be switched off.
#[tauri::command]
pub fn loop_skill_delete(state: State<'_, AppState>, id: String) -> R<()> {
    skill_delete_impl(&state, id)
}

/// `loop_skill_delete` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn skill_delete_impl(state: &AppState, id: String) -> R<()> {
    ins::remove_user_skill(&id).map_err(e)?;
    if let Err(err) = loop_core::chat::usage::forget(&state.engine.store, &id) {
        log::warn!("clear chat skill usage: {err:#}");
    }
    // Its switch goes with it; added back later it starts switched on.
    let _ = loop_core::chat::set_skill_enabled(&id, true);
    Ok(())
}

/// Where to install from: a `path` on this computer, a `url`, or pasted `text`.
#[derive(Deserialize)]
pub struct Source {
    kind: String,
    value: String,
}

#[tauri::command]
pub async fn loop_skill_install_preview(source: Source) -> R<ins::Preview> {
    let token = match source.kind.as_str() {
        "path" => {
            let p = std::path::PathBuf::from(source.value.trim());
            tokio::task::spawn_blocking(move || ins::stage_path(&p, None))
                .await
                .map_err(|x| x.to_string())?
                .map_err(e)?
        }
        "text" => ins::stage_text(&source.value).map_err(e)?,
        "url" => stage_url(source.value.trim()).await.map_err(e)?,
        k => return Err(format!("不认识的安装来源：{k}")),
    };
    ins::preview(token).map_err(e)
}

/// Install the picked skills from a preview. `overwrite` only when the user said so.
#[tauri::command]
pub fn loop_skill_install_commit(
    token: String,
    ids: Vec<String>,
    overwrite: bool,
) -> R<Vec<String>> {
    ins::commit_skills(&token, &ids, overwrite).map_err(e)
}

/// The user closed the preview without installing.
#[tauri::command]
pub fn loop_skill_install_cancel(token: String) {
    ins::discard(&token);
}

// ---- MCP ----

/// The model process, asked to do something about one server. A process that isn't up is fine:
/// nothing is connected then either.
async fn agent_call(state: &AppState, method: &str, params: Value) -> Result<Value> {
    use loop_core::agent::Agent as _;
    state.engine.agent.call(method, params).await
}

fn settings_path(state: &AppState) -> std::path::PathBuf {
    state.engine.paths.settings.clone()
}

/// What the page lists: every server (secrets masked), whether its command is found, and what is
/// allowed for good. Desktop chat uses the Alma adapter for MCP execution.
#[tauri::command]
pub async fn loop_mcp_list(state: State<'_, AppState>) -> R<Value> {
    mcp_list_impl(&state).await
}

/// `loop_mcp_list` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn mcp_list_impl(state: &AppState) -> R<Value> {
    let s = state.engine.settings();
    let sp = settings_path(state);
    tokio::task::spawn_blocking(move || {
        let path = mcp::login_path();
        let mut servers: Vec<Value> = mcp::list(&s)
            .iter()
            .map(|(n, x)| mcp::view(n, x, &path))
            .collect();
        // Servers that come with plugins: shown here, switched with their plugin.
        for (origin, n, x, on, approved) in plug::plugin_servers(&s, &sp) {
            let mut v = mcp::view(&n, &x, &path);
            v["origin"] = json!(origin);
            v["enabled"] = json!(on);
            v["approvedAt"] = json!(approved);
            servers.push(v);
        }
        let harness = "loop";
        json!({ "servers": servers, "always": mcp::always(&s), "harness": harness, "path": path })
    })
    .await
    .map_err(|x| x.to_string())
}

/// Pasted text → the servers it describes (nothing saved, nothing run).
#[tauri::command]
pub fn loop_mcp_parse(text: String) -> R<Vec<Value>> {
    mcp_parse_impl(text)
}

/// `loop_mcp_parse` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn mcp_parse_impl(text: String) -> R<Vec<Value>> {
    mcp::parse_paste(&text).map_err(e).map(|v| {
        v.into_iter()
            .map(|(name, server)| json!({ "name": name, "server": server }))
            .collect()
    })
}

/// Save a server. `approve`: the user read what will run and said yes (nothing connects before that).
#[tauri::command]
pub async fn loop_mcp_save(
    state: State<'_, AppState>,
    name: String,
    server: mcp::McpServer,
    approve: bool,
) -> R<()> {
    let path = settings_path(&state);
    let n = name.clone();
    tokio::task::spawn_blocking(move || -> Result<()> {
        mcp::upsert(&path, &n, server)?;
        if approve {
            mcp::approve(&path, &n)?;
        }
        Ok(())
    })
    .await
    .map_err(|x| x.to_string())?
    .map_err(e)?;
    // What was connected under the old settings goes; the next use opens it fresh.
    let _ = agent_call(&state, "mcp_restart", json!({ "name": name })).await;
    Ok(())
}

#[tauri::command]
pub async fn loop_mcp_remove(state: State<'_, AppState>, name: String) -> R<()> {
    mcp_remove_impl(&state, name).await
}

/// `loop_mcp_remove` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn mcp_remove_impl(state: &AppState, name: String) -> R<()> {
    mcp::remove(&settings_path(state), &name).map_err(e)?;
    let _ = agent_call(state, "mcp_restart", json!({ "name": name })).await;
    Ok(())
}

#[tauri::command]
pub async fn loop_mcp_set_enabled(
    state: State<'_, AppState>,
    name: String,
    enabled: bool,
) -> R<()> {
    mcp_set_enabled_impl(&state, name, enabled).await
}

/// `loop_mcp_set_enabled` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn mcp_set_enabled_impl(state: &AppState, name: String, enabled: bool) -> R<()> {
    mcp::set_enabled(&settings_path(state), &name, enabled).map_err(e)?;
    if !enabled {
        let _ = agent_call(state, "mcp_restart", json!({ "name": name })).await;
    }
    Ok(())
}

/// `scope`: "chat" | "errand".
#[tauri::command]
pub async fn loop_mcp_set_scope(
    state: State<'_, AppState>,
    name: String,
    scope: String,
    on: bool,
) -> R<()> {
    mcp_set_scope_impl(&state, name, scope, on).await
}

/// `loop_mcp_set_scope` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn mcp_set_scope_impl(state: &AppState, name: String, scope: String, on: bool) -> R<()> {
    let path = settings_path(state);
    mcp::set_scope(&path, &name, &scope, on).map_err(e)?;
    // Used nowhere any more: close the connection (it reopens by itself when something needs it).
    if !on {
        let s = state.engine.settings();
        if mcp::list(&s)
            .iter()
            .any(|(n, x)| *n == name && !x.chat && !x.errand)
        {
            let _ = agent_call(state, "mcp_restart", json!({ "name": name })).await;
        }
    }
    Ok(())
}

/// The user said yes to running a server that was saved without it.
#[tauri::command]
pub fn loop_mcp_approve(state: State<'_, AppState>, name: String) -> R<()> {
    mcp_approve_impl(&state, name)
}

/// `loop_mcp_approve` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn mcp_approve_impl(state: &AppState, name: String) -> R<()> {
    mcp::approve(&settings_path(state), &name).map_err(e)
}

/// Say how risky one tool is (`level` empty: back to what the server says).
#[tauri::command]
pub fn loop_mcp_set_tool_level(
    state: State<'_, AppState>,
    name: String,
    tool: String,
    level: String,
) -> R<()> {
    mcp_set_tool_level_impl(&state, name, tool, level)
}

/// `loop_mcp_set_tool_level` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn mcp_set_tool_level_impl(
    state: &AppState,
    name: String,
    tool: String,
    level: String,
) -> R<()> {
    mcp::set_tool_level(&settings_path(state), &name, &tool, &level).map_err(e)
}

/// Connect once and list the tools (with their levels). Only for a server the user has approved.
#[tauri::command]
pub async fn loop_mcp_test(state: State<'_, AppState>, name: String) -> R<Value> {
    mcp_test_impl(&state, name).await
}

/// `loop_mcp_test` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn mcp_test_impl(state: &AppState, name: String) -> R<Value> {
    let s = state.engine.settings();
    let sp = settings_path(state);
    let mine = mcp::list(&s)
        .into_iter()
        .find(|(n, _)| *n == name)
        .map(|(_, x)| x);
    // A server of a plugin is allowed with its plugin.
    let from_plugin = plug::plugin_servers(&s, &sp)
        .into_iter()
        .find(|(_, n, ..)| *n == name)
        .map(|(_, _, mut x, _, ap)| {
            x.approved_at = ap;
            x
        });
    let x = mine
        .or(from_plugin)
        .ok_or_else(|| format!("没有叫「{name}」的 MCP"))?;
    if x.approved_at.is_none() {
        return Err("还没有你的同意：先在这个 MCP 上点「允许运行」".into());
    }
    let cfg = json!({ "command": x.command, "args": x.args, "env": x.env, "cwd": x.cwd, "url": x.url, "headers": x.headers, "tools": x.tools });
    agent_call(state, "mcp_test", json!({ "name": name, "cfg": cfg }))
        .await
        .map_err(e)
}

#[tauri::command]
pub async fn loop_mcp_restart(state: State<'_, AppState>, name: String) -> R<()> {
    mcp_restart_impl(&state, name).await
}

/// `loop_mcp_restart` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn mcp_restart_impl(state: &AppState, name: String) -> R<()> {
    agent_call(state, "mcp_restart", json!({ "name": name }))
        .await
        .map(|_| ())
        .map_err(e)
}

// ---- 审批 and 调用记录 ----

/// The user's answer to a card: "once" | "thread" | "always" | "deny".
#[tauri::command]
pub fn loop_ext_approve(state: State<'_, AppState>, id: String, decision: String) -> R<()> {
    ext_approve_impl(&state, id, decision)
}

/// `loop_ext_approve` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
/// The first client to answer wins; the card then closes everywhere (`approval` with `closed`).
pub fn ext_approve_impl(state: &AppState, id: String, decision: String) -> R<()> {
    if !matches!(decision.as_str(), "once" | "thread" | "always" | "deny") {
        return Err(format!("不认识的回答：{decision}"));
    }
    let tx = state
        .engine
        .approvals
        .lock()
        .unwrap()
        .get_mut(&id)
        .and_then(|p| p.reply.take());
    match tx {
        Some(tx) => tx.send(decision).map_err(|_| "已经过期了".to_string()),
        None => Err("这个请求已经过期了（超过 5 分钟没回答会按「不允许」处理）".into()),
    }
}

/// Take back a「始终允许」.
#[tauri::command]
pub fn loop_permission_remove(state: State<'_, AppState>, server: String, tool: String) -> R<()> {
    permission_remove_impl(&state, server, tool)
}

/// `loop_permission_remove` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn permission_remove_impl(state: &AppState, server: String, tool: String) -> R<()> {
    crate::engine::revoke_approval(
        &state.engine.approvals,
        &settings_path(state),
        &server,
        &tool,
    )
    .map_err(e)?;
    if server == "Codex" && tool == "computer" {
        state.engine.computer_threads.lock().unwrap().clear();
    }
    Ok(())
}

#[tauri::command]
pub fn loop_audit_tail(state: State<'_, AppState>, n: Option<usize>) -> R<Vec<Value>> {
    audit_tail_impl(&state, n)
}

/// `loop_audit_tail` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn audit_tail_impl(state: &AppState, n: Option<usize>) -> R<Vec<Value>> {
    mcp::audit_tail(&settings_path(state), n.unwrap_or(100).min(500)).map_err(e)
}

#[tauri::command]
pub fn loop_audit_clear(state: State<'_, AppState>) -> R<()> {
    audit_clear_impl(&state)
}

/// `loop_audit_clear` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn audit_clear_impl(state: &AppState) -> R<()> {
    mcp::audit_clear(&settings_path(state)).map_err(e)
}

// ---- 插件 ----

#[tauri::command]
pub async fn loop_plugins_list(state: State<'_, AppState>) -> R<Vec<plug::Plugin>> {
    plugins_list_impl(&state).await
}

/// `loop_plugins_list` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn plugins_list_impl(state: &AppState) -> R<Vec<plug::Plugin>> {
    let (s, sp) = (state.engine.settings(), settings_path(state));
    tokio::task::spawn_blocking(move || plug::plugins(&s, &sp))
        .await
        .map_err(|x| x.to_string())
}

/// Install the plugin found in a preview (it starts on; its programs wait for the yes).
#[tauri::command]
pub async fn loop_plugin_install_commit(token: String, overwrite: bool) -> R<plug::Plugin> {
    let _guard = if overwrite
        && ins::find_plugin(&token)
            .map_err(e)?
            .is_some_and(|(_, p)| p.id == "sma")
    {
        Some(crate::sma_setup::disconnect().await.map_err(e)?)
    } else {
        None
    };
    ins::commit_plugin(&token, overwrite).map_err(e)
}

#[tauri::command]
pub async fn loop_plugin_set_enabled(
    state: State<'_, AppState>,
    id: String,
    enabled: bool,
) -> R<()> {
    plugin_set_enabled_impl(&state, id, enabled).await
}

/// `loop_plugin_set_enabled` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn plugin_set_enabled_impl(state: &AppState, id: String, enabled: bool) -> R<()> {
    let _guard = if id == "sma" && !enabled {
        Some(crate::sma_setup::disconnect().await.map_err(e)?)
    } else {
        None
    };
    plug::set_enabled(&settings_path(state), &id, enabled).map_err(e)?;
    if !enabled {
        drop_plugin_servers(state, &id).await;
    }
    Ok(())
}

#[tauri::command]
pub fn loop_plugin_set_chat(state: State<'_, AppState>, id: String, on: bool) -> R<()> {
    plugin_set_chat_impl(&state, id, on)
}

/// `loop_plugin_set_chat` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn plugin_set_chat_impl(state: &AppState, id: String, on: bool) -> R<()> {
    plug::set_chat(&settings_path(state), &id, on).map_err(e)
}

/// Use the plugin's MCP servers in tasks on the phone.
#[tauri::command]
pub fn loop_plugin_set_errand(state: State<'_, AppState>, id: String, on: bool) -> R<()> {
    plugin_set_errand_impl(&state, id, on)
}

/// `loop_plugin_set_errand` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn plugin_set_errand_impl(state: &AppState, id: String, on: bool) -> R<()> {
    plug::set_errand(&settings_path(state), &id, on).map_err(e)
}

/// The user read what the plugin runs and said yes.
#[tauri::command]
pub fn loop_plugin_approve(state: State<'_, AppState>, id: String) -> R<()> {
    plugin_approve_impl(&state, id)
}

/// `loop_plugin_approve` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn plugin_approve_impl(state: &AppState, id: String) -> R<()> {
    plug::approve(&settings_path(state), &id).map_err(e)
}

#[tauri::command]
pub async fn loop_plugin_remove(state: State<'_, AppState>, id: String) -> R<()> {
    plugin_remove_impl(&state, id).await
}

/// `loop_plugin_remove` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub async fn plugin_remove_impl(state: &AppState, id: String) -> R<()> {
    let _guard = if id == "sma" {
        Some(crate::sma_setup::disconnect().await.map_err(e)?)
    } else {
        None
    };
    drop_plugin_servers(state, &id).await;
    if id == "sma" {
        crate::sma_setup::remember_removal(&settings_path(state)).map_err(e)?;
    }
    plug::remove(&settings_path(state), &id).map_err(e)?;
    Ok(())
}

/// Servers of a plugin that went away or off are disconnected.
async fn drop_plugin_servers(state: &AppState, id: &str) {
    let (s, sp) = (state.engine.settings(), settings_path(state));
    let names: Vec<String> = plug::plugins(&s, &sp)
        .into_iter()
        .filter(|p| p.id == id)
        .flat_map(|p| p.mcp.into_iter().map(|m| m.name))
        .collect();
    for n in names {
        let _ = agent_call(state, "mcp_restart", json!({ "name": n })).await;
    }
}

// ---- Hook ----

/// The user's hooks, those of plugins, and the points a hook can be attached to.
#[tauri::command]
pub fn loop_hooks_list(state: State<'_, AppState>) -> R<Value> {
    hooks_list_impl(&state)
}

/// `loop_hooks_list` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn hooks_list_impl(state: &AppState) -> R<Value> {
    let (s, sp) = (state.engine.settings(), settings_path(state));
    let from_plugins: Vec<plug::HookDef> = plug::plugins(&s, &sp)
        .into_iter()
        .filter(|p| p.enabled)
        .flat_map(|p| p.hooks)
        .collect();
    Ok(
        json!({ "hooks": plug::hooks(&s), "pluginHooks": from_plugins, "events": plug::EVENTS, "harness": "loop" }),
    )
}

/// Save a hook (`id` empty = new). `approve`: the user read the command and said yes.
#[tauri::command]
pub fn loop_hook_save(state: State<'_, AppState>, hook: plug::HookDef, approve: bool) -> R<String> {
    plug::save_hook(&settings_path(&state), hook, approve).map_err(e)
}

#[tauri::command]
pub fn loop_hook_remove(state: State<'_, AppState>, id: String) -> R<()> {
    hook_remove_impl(&state, id)
}

/// `loop_hook_remove` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn hook_remove_impl(state: &AppState, id: String) -> R<()> {
    plug::remove_hook(&settings_path(state), &id).map_err(e)
}

#[tauri::command]
pub fn loop_hook_set_enabled(state: State<'_, AppState>, id: String, enabled: bool) -> R<()> {
    hook_set_enabled_impl(&state, id, enabled)
}

/// `loop_hook_set_enabled` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn hook_set_enabled_impl(state: &AppState, id: String, enabled: bool) -> R<()> {
    plug::set_hook_enabled(&settings_path(state), &id, enabled).map_err(e)
}

#[tauri::command]
pub fn loop_hook_approve(state: State<'_, AppState>, id: String) -> R<()> {
    hook_approve_impl(&state, id)
}

/// `loop_hook_approve` without Tauri: the host dispatch table (`dispatch.rs`) calls this too.
pub fn hook_approve_impl(state: &AppState, id: String) -> R<()> {
    plug::approve_hook(&settings_path(state), &id).map_err(e)
}

// ---- 从 Claude Code 导入 ----

fn home_dir() -> std::path::PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
        .unwrap_or_default()
}

/// What Claude Code has on this computer (only looked at).
#[tauri::command]
pub async fn loop_import_scan(state: State<'_, AppState>) -> R<plug::ClaudeScan> {
    let sp = settings_path(&state);
    tokio::task::spawn_blocking(move || plug::scan_claude(&home_dir(), &sp))
        .await
        .map_err(|x| x.to_string())
}

#[derive(Deserialize)]
pub struct Pick {
    kind: String,
    id: String,
}

/// Take the picked things over. Each one on its own: a failure is reported and the rest go on.
/// MCP servers and hooks are saved as allowed (the page showed their commands and asked); a
/// plugin's programs still wait for the yes on the plugin.
#[tauri::command]
pub fn loop_import_commit(state: State<'_, AppState>, picks: Vec<Pick>) -> R<Value> {
    let sp = settings_path(&state);
    let sc = plug::scan_claude(&home_dir(), &sp);
    let (mut done, mut failed) = (vec![], vec![]);
    for p in picks {
        let r: Result<String> = (|| match p.kind.as_str() {
            "skill" => {
                let (_, dir) = sc
                    .skill_paths
                    .iter()
                    .find(|(id, _)| *id == p.id)
                    .context("找不到这个技能")?;
                let token = ins::stage_path(dir, Some(&p.id))?;
                ins::commit_skills(&token, std::slice::from_ref(&p.id), false)
                    .map(|v| v.join("、"))
                    .inspect_err(|_| ins::discard(&token))
            }
            "mcp" => {
                let (n, x) = sc
                    .servers
                    .iter()
                    .find(|(n, _)| *n == p.id)
                    .context("找不到这个 MCP")?;
                mcp::upsert(&sp, n, x.clone())?;
                mcp::approve(&sp, n)?;
                Ok(n.clone())
            }
            "hook" => {
                let mut h = sc
                    .hook_defs
                    .iter()
                    .find(|h| h.id == p.id)
                    .cloned()
                    .context("找不到这条 hook")?;
                h.id.clear();
                plug::save_hook(&sp, h, true)
            }
            "plugin" => {
                let (_, dir) = sc
                    .plugin_paths
                    .iter()
                    .find(|(id, _)| *id == p.id)
                    .context("找不到这个插件")?;
                let token = ins::stage_path(dir, Some(&p.id))?;
                ins::commit_plugin(&token, false)
                    .map(|x| x.name)
                    .inspect_err(|_| ins::discard(&token))
            }
            k => bail!("不认识的类型：{k}"),
        })();
        match r {
            Ok(_) => done.push(format!("{}:{}", p.kind, p.id)),
            Err(err) => {
                failed.push(json!({ "kind": p.kind, "id": p.id, "error": format!("{err:#}") }))
            }
        }
    }
    Ok(json!({ "done": done, "failed": failed }))
}

// ---- 对话里让 Loop 自己装 ----

/// What the 对话's `install_extension` tool asks of Loop: `ext_preview` (look inside, say what is
/// there), `ext_commit` (install it), `ext_cancel` (the user said no). Nothing is installed
/// before the user has seen the summary and said yes (the model process asks, see agent/mcp/install.ts).
pub async fn chat_install(settings: &std::path::Path, name: &str, args: Value) -> Result<Value> {
    match name {
        "ext_preview" => {
            let (kind, value) = (
                args["kind"].as_str().unwrap_or(""),
                args["value"].as_str().unwrap_or("").trim().to_string(),
            );
            ensure!(!value.is_empty(), "没有给要装的东西");
            let looks_like_skill = value.trim_start().starts_with("---");
            let token = match kind {
                "url" => stage_url(&value).await,
                "text" if looks_like_skill => ins::stage_text(&value),
                "text" => {
                    // Not a skill: an MCP config or a command line.
                    let found = mcp::parse_paste(&value)
                        .map_err(|x| anyhow::anyhow!("看不出这是技能、插件还是 MCP：{x:#}"))?;
                    let summary: Vec<String> = found
                        .iter()
                        .map(|(n, x)| {
                            format!(
                                "MCP「{n}」：{}{}",
                                mcp::command_line(x),
                                if x.env.is_empty() {
                                    String::new()
                                } else {
                                    format!(
                                        "（带环境变量 {}）",
                                        x.env.keys().cloned().collect::<Vec<_>>().join("、")
                                    )
                                }
                            )
                        })
                        .collect();
                    return Ok(
                        json!({ "ok": true, "kind": "mcp", "summary": summary.join("\n"), "warnings": ["装好后会允许它在你电脑上运行这条命令"] }),
                    );
                }
                k => bail!("不认识的来源：{k}"),
            }?;
            let pv = ins::preview(token.clone())?;
            let mut lines: Vec<String> = vec![];
            if let Some(p) = &pv.plugin {
                lines.push(format!(
                    "插件「{}」{}：{}",
                    p.name, p.version, p.description
                ));
                lines.extend(
                    p.skills
                        .iter()
                        .map(|k| format!("  技能「{}」：{}", k.name, k.description)),
                );
                lines.extend(p.mcp.iter().map(|m| format!("  MCP：{}", m.command_line)));
                lines.extend(
                    p.hooks
                        .iter()
                        .map(|h| format!("  hook {} → {}", h.event, h.command)),
                );
            }
            lines.extend(
                pv.skills
                    .iter()
                    .map(|k| format!("技能「{}」：{}", k.name, k.description)),
            );
            Ok(
                json!({ "ok": true, "kind": if pv.plugin.is_some() { "plugin" } else { "skills" }, "token": pv.token, "summary": lines.join("\n"), "warnings": pv.warnings,
                       "ids": pv.skills.iter().map(|k| k.id.clone()).collect::<Vec<_>>(), "exists": pv.plugin_exists || pv.skills.iter().any(|k| k.exists) }),
            )
        }
        "ext_commit" => match args["kind"].as_str().unwrap_or("") {
            "plugin" => {
                let p = ins::commit_plugin(args["token"].as_str().unwrap_or(""), false)?;
                Ok(
                    json!({ "installed": [format!("插件「{}」", p.name)], "note": if p.needs_approval { "它带了要运行的程序（MCP / hook），要用户在「设置 → 插件」里看过命令并点允许才会启动" } else { "已经可以用了" } }),
                )
            }
            "skills" => {
                let ids: Vec<String> = args["ids"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .filter_map(|x| x.as_str().map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let done = ins::commit_skills(args["token"].as_str().unwrap_or(""), &ids, false)?;
                Ok(json!({ "installed": done, "note": "已经可以用了：对话里输入「/」就能选" }))
            }
            "mcp" => {
                let found = mcp::parse_paste(args["text"].as_str().unwrap_or(""))?;
                for (n, x) in &found {
                    mcp::upsert(settings, n, x.clone())?;
                    mcp::approve(settings, n)?;
                }
                Ok(
                    json!({ "installed": found.iter().map(|(n, _)| format!("MCP「{n}」")).collect::<Vec<_>>(), "note": "下一条消息起就能用它的工具了" }),
                )
            }
            k => bail!("不认识的类型：{k}"),
        },
        "ext_cancel" => {
            ins::discard(args["token"].as_str().unwrap_or(""));
            Ok(json!({ "ok": true }))
        }
        n => bail!("unknown tool {n}"),
    }
}

// ---- from a link ----

/// `https://github.com/o/r` (or `/tree/…`) → clone URL; a `/blob/` link → the raw file.
fn normalize(url: &str) -> (String, bool) {
    let u = url.trim().trim_end_matches('/');
    if let Some(rest) = u.strip_prefix("https://github.com/") {
        let parts: Vec<&str> = rest.split('/').collect();
        if parts.len() >= 4 && parts[2] == "blob" {
            return (
                format!(
                    "https://raw.githubusercontent.com/{}/{}/{}",
                    parts[0],
                    parts[1],
                    parts[3..].join("/")
                ),
                false,
            );
        }
        if parts.len() >= 2 && !rest.contains(".zip") && !rest.ends_with(".md") {
            return (
                format!(
                    "https://github.com/{}/{}.git",
                    parts[0],
                    parts[1].trim_end_matches(".git")
                ),
                true,
            );
        }
    }
    (
        u.to_string(),
        u.ends_with(".git") || u.starts_with("git@") || u.starts_with("ssh://"),
    )
}

pub async fn stage_url(url: &str) -> Result<String> {
    ensure!(!url.is_empty(), "请粘贴一个链接");
    let (u, is_git) = normalize(url);
    if is_git {
        return clone(&u).await;
    }
    ensure!(
        u.starts_with("https://"),
        "只支持 https:// 开头的链接（或 git 仓库地址）"
    );
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .user_agent(concat!("Loop/", env!("CARGO_PKG_VERSION")))
        .build()?;
    let mut res = client
        .get(&u)
        .send()
        .await
        .with_context(|| format!("连不上 {u}"))?;
    ensure!(res.status().is_success(), "下载失败：{}", res.status());
    // Stop reading at the limit instead of trusting the Content-Length.
    let mut bytes: Vec<u8> = vec![];
    while let Some(chunk) = res.chunk().await? {
        bytes.extend_from_slice(&chunk);
        ensure!(
            (bytes.len() as u64) <= ins::MAX_TOTAL,
            "文件太大了（超过 {} MB）",
            ins::MAX_TOTAL / 1048576
        );
    }
    let name = u
        .rsplit('/')
        .next()
        .unwrap_or("skill")
        .split(['?', '#'])
        .next()
        .unwrap_or("skill");
    let stem = name.rsplit_once('.').map(|(a, _)| a).unwrap_or(name);
    let ext = if bytes.starts_with(b"PK\x03\x04") {
        "zip"
    } else {
        "md"
    };
    tokio::task::spawn_blocking({
        let stem = stem.to_string();
        move || ins::stage_download(&bytes, &stem, ext)
    })
    .await?
}

/// `git clone --depth 1`, with git's own hooks and unusual transports off, then stage the copy.
async fn clone(url: &str) -> Result<String> {
    let ok = url.starts_with("https://")
        || url.starts_with("ssh://")
        || (url.starts_with("git@") && url.contains(':'));
    ensure!(
        ok && !url.starts_with('-'),
        "只支持 https:// 或 ssh 的 git 地址"
    );
    let name = url
        .trim_end_matches(".git")
        .rsplit(['/', ':'])
        .next()
        .unwrap_or("skill")
        .to_string();
    let tmp = std::env::temp_dir().join(format!("loop-git-{}-{}", std::process::id(), name));
    let _ = std::fs::remove_dir_all(&tmp);
    let out = tokio::time::timeout(
        Duration::from_secs(120),
        tokio::process::Command::new("git")
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "protocol.allow=never",
                "-c",
                "protocol.https.allow=always",
                "-c",
                "protocol.ssh.allow=always",
            ])
            .args([
                "clone",
                "--depth",
                "1",
                "--single-branch",
                "--no-tags",
                "--",
                url,
            ])
            .arg(&tmp)
            .env("GIT_TERMINAL_PROMPT", "0")
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| anyhow::anyhow!("下载超时（超过 2 分钟）"))?
    .map_err(|x| anyhow::anyhow!("没法运行 git（电脑上装了吗？）：{x}"))?;
    if !out.status.success() {
        let _ = std::fs::remove_dir_all(&tmp);
        bail!(
            "git 下载失败：{}",
            String::from_utf8_lossy(&out.stderr)
                .lines()
                .last()
                .unwrap_or("")
                .trim()
        );
    }
    let tmp2 = tmp.clone();
    let r = tokio::task::spawn_blocking(move || ins::stage_path(&tmp2, Some(&name))).await?;
    let _ = std::fs::remove_dir_all(&tmp);
    r
}

#[cfg(test)]
mod tests {
    use super::normalize;

    #[test]
    fn github_links_become_clone_or_raw() {
        assert_eq!(
            normalize("https://github.com/o/r"),
            ("https://github.com/o/r.git".into(), true)
        );
        assert_eq!(
            normalize("https://github.com/o/r/tree/main/skills"),
            ("https://github.com/o/r.git".into(), true)
        );
        assert_eq!(
            normalize("https://github.com/o/r/blob/main/a/SKILL.md"),
            (
                "https://raw.githubusercontent.com/o/r/main/a/SKILL.md".into(),
                false
            )
        );
        assert_eq!(
            normalize("https://example.com/pack.zip"),
            ("https://example.com/pack.zip".into(), false)
        );
        assert_eq!(
            normalize("git@github.com:o/r.git"),
            ("git@github.com:o/r.git".into(), true)
        );
    }
}
