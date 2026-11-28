//! Commands for managing extensions in 设置: chat skills now; MCP, plugins and hooks join here.
//! Installing is always two steps — preview (what is in it, nothing saved) then commit.

use crate::commands::AppState;
use anyhow::{Context, Result, bail, ensure};
use loop_core::ext_install as ins;
use loop_core::ext_mcp as mcp;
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
pub fn loop_skills_all(state: State<'_, AppState>) -> R<Vec<loop_core::chat::AiSkill>> {
    Ok(loop_core::chat::ai_skills_all(&state.engine.paths.skills, true))
}

#[tauri::command]
pub fn loop_skill_set_enabled(id: String, enabled: bool) -> R<()> {
    loop_core::chat::set_skill_enabled(&id, enabled).map_err(e)
}

/// Delete one of the user's own skills. The bundled ones can only be switched off.
#[tauri::command]
pub fn loop_skill_delete(id: String) -> R<()> {
    ins::remove_user_skill(&id).map_err(e)?;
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
            tokio::task::spawn_blocking(move || ins::stage_path(&p, None)).await.map_err(|x| x.to_string())?.map_err(e)?
        }
        "text" => ins::stage_text(&source.value).map_err(e)?,
        "url" => stage_url(source.value.trim()).await.map_err(e)?,
        k => return Err(format!("不认识的安装来源：{k}")),
    };
    ins::preview(token).map_err(e)
}

/// Install the picked skills from a preview. `overwrite` only when the user said so.
#[tauri::command]
pub fn loop_skill_install_commit(token: String, ids: Vec<String>, overwrite: bool) -> R<Vec<String>> {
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
async fn agent_call(state: &State<'_, AppState>, method: &str, params: Value) -> Result<Value> {
    use loop_core::agent::Agent as _;
    state.engine.agent.call(method, params).await
}

fn settings_path(state: &State<'_, AppState>) -> std::path::PathBuf {
    state.engine.paths.settings.clone()
}

/// What the page lists: every server (secrets masked), whether its command is found, and what is
/// allowed for good. `harness` says whether the 对话 engine can use them at all (pi only).
#[tauri::command]
pub async fn loop_mcp_list(state: State<'_, AppState>) -> R<Value> {
    let s = state.engine.settings();
    tokio::task::spawn_blocking(move || {
        let path = mcp::login_path();
        let servers: Vec<Value> = mcp::list(&s).iter().map(|(n, x)| mcp::view(n, x, &path)).collect();
        let harness = if s.extra.get("harness").and_then(Value::as_str) == Some("ai-sdk") { "ai-sdk" } else { "pi" };
        json!({ "servers": servers, "always": mcp::always(&s), "harness": harness, "path": path })
    })
    .await
    .map_err(|x| x.to_string())
}

/// Pasted text → the servers it describes (nothing saved, nothing run).
#[tauri::command]
pub fn loop_mcp_parse(text: String) -> R<Vec<Value>> {
    mcp::parse_paste(&text).map_err(e).map(|v| v.into_iter().map(|(name, server)| json!({ "name": name, "server": server })).collect())
}

/// Save a server. `approve`: the user read what will run and said yes (nothing connects before that).
#[tauri::command]
pub async fn loop_mcp_save(state: State<'_, AppState>, name: String, server: mcp::McpServer, approve: bool) -> R<()> {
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
    mcp::remove(&settings_path(&state), &name).map_err(e)?;
    let _ = agent_call(&state, "mcp_restart", json!({ "name": name })).await;
    Ok(())
}

#[tauri::command]
pub async fn loop_mcp_set_enabled(state: State<'_, AppState>, name: String, enabled: bool) -> R<()> {
    mcp::set_enabled(&settings_path(&state), &name, enabled).map_err(e)?;
    if !enabled {
        let _ = agent_call(&state, "mcp_restart", json!({ "name": name })).await;
    }
    Ok(())
}

/// `scope`: "chat" | "errand".
#[tauri::command]
pub fn loop_mcp_set_scope(state: State<'_, AppState>, name: String, scope: String, on: bool) -> R<()> {
    if scope == "errand" && on {
        return Err("手机任务里用 MCP 还没开放".into());
    }
    mcp::set_scope(&settings_path(&state), &name, &scope, on).map_err(e)
}

/// The user said yes to running a server that was saved without it.
#[tauri::command]
pub fn loop_mcp_approve(state: State<'_, AppState>, name: String) -> R<()> {
    mcp::approve(&settings_path(&state), &name).map_err(e)
}

/// Say how risky one tool is (`level` empty: back to what the server says).
#[tauri::command]
pub fn loop_mcp_set_tool_level(state: State<'_, AppState>, name: String, tool: String, level: String) -> R<()> {
    mcp::set_tool_level(&settings_path(&state), &name, &tool, &level).map_err(e)
}

/// Connect once and list the tools (with their levels). Only for a server the user has approved.
#[tauri::command]
pub async fn loop_mcp_test(state: State<'_, AppState>, name: String) -> R<Value> {
    let s = state.engine.settings();
    let x = mcp::list(&s).into_iter().find(|(n, _)| *n == name).map(|(_, x)| x).ok_or_else(|| format!("没有叫「{name}」的 MCP"))?;
    if x.approved_at.is_none() {
        return Err("还没有你的同意：先在这个 MCP 上点「允许运行」".into());
    }
    let cfg = json!({ "command": x.command, "args": x.args, "env": x.env, "cwd": x.cwd, "url": x.url, "headers": x.headers, "tools": x.tools });
    agent_call(&state, "mcp_test", json!({ "name": name, "cfg": cfg })).await.map_err(e)
}

#[tauri::command]
pub async fn loop_mcp_restart(state: State<'_, AppState>, name: String) -> R<()> {
    agent_call(&state, "mcp_restart", json!({ "name": name })).await.map(|_| ()).map_err(e)
}

// ---- 审批 and 调用记录 ----

/// The user's answer to a card: "once" | "thread" | "always" | "deny".
#[tauri::command]
pub fn loop_ext_approve(state: State<'_, AppState>, id: String, decision: String) -> R<()> {
    if !matches!(decision.as_str(), "once" | "thread" | "always" | "deny") {
        return Err(format!("不认识的回答：{decision}"));
    }
    let tx = state.engine.approvals.lock().unwrap().remove(&id);
    match tx {
        Some(tx) => tx.send(decision).map_err(|_| "已经过期了".to_string()),
        None => Err("这个请求已经过期了（超过 5 分钟没回答会按「不允许」处理）".into()),
    }
}

/// Take back a「始终允许」.
#[tauri::command]
pub fn loop_permission_remove(state: State<'_, AppState>, server: String, tool: String) -> R<()> {
    mcp::remove_always(&settings_path(&state), &server, &tool).map_err(e)
}

#[tauri::command]
pub fn loop_audit_tail(state: State<'_, AppState>, n: Option<usize>) -> R<Vec<Value>> {
    mcp::audit_tail(&settings_path(&state), n.unwrap_or(100).min(500)).map_err(e)
}

#[tauri::command]
pub fn loop_audit_clear(state: State<'_, AppState>) -> R<()> {
    mcp::audit_clear(&settings_path(&state)).map_err(e)
}

// ---- from a link ----

/// `https://github.com/o/r` (or `/tree/…`) → clone URL; a `/blob/` link → the raw file.
fn normalize(url: &str) -> (String, bool) {
    let u = url.trim().trim_end_matches('/');
    if let Some(rest) = u.strip_prefix("https://github.com/") {
        let parts: Vec<&str> = rest.split('/').collect();
        if parts.len() >= 4 && parts[2] == "blob" {
            return (format!("https://raw.githubusercontent.com/{}/{}/{}", parts[0], parts[1], parts[3..].join("/")), false);
        }
        if parts.len() >= 2 && !rest.contains(".zip") && !rest.ends_with(".md") {
            return (format!("https://github.com/{}/{}.git", parts[0], parts[1].trim_end_matches(".git")), true);
        }
    }
    (u.to_string(), u.ends_with(".git") || u.starts_with("git@") || u.starts_with("ssh://"))
}

pub async fn stage_url(url: &str) -> Result<String> {
    ensure!(!url.is_empty(), "请粘贴一个链接");
    let (u, is_git) = normalize(url);
    if is_git {
        return clone(&u).await;
    }
    ensure!(u.starts_with("https://"), "只支持 https:// 开头的链接（或 git 仓库地址）");
    let client = reqwest::Client::builder().timeout(Duration::from_secs(60)).user_agent(concat!("Loop/", env!("CARGO_PKG_VERSION"))).build()?;
    let mut res = client.get(&u).send().await.with_context(|| format!("连不上 {u}"))?;
    ensure!(res.status().is_success(), "下载失败：{}", res.status());
    // Stop reading at the limit instead of trusting the Content-Length.
    let mut bytes: Vec<u8> = vec![];
    while let Some(chunk) = res.chunk().await? {
        bytes.extend_from_slice(&chunk);
        ensure!((bytes.len() as u64) <= ins::MAX_TOTAL, "文件太大了（超过 {} MB）", ins::MAX_TOTAL / 1048576);
    }
    let name = u.rsplit('/').next().unwrap_or("skill").split(['?', '#']).next().unwrap_or("skill");
    let stem = name.rsplit_once('.').map(|(a, _)| a).unwrap_or(name);
    let ext = if bytes.starts_with(b"PK\x03\x04") { "zip" } else { "md" };
    tokio::task::spawn_blocking({
        let stem = stem.to_string();
        move || ins::stage_download(&bytes, &stem, ext)
    })
    .await?
}

/// `git clone --depth 1`, with git's own hooks and unusual transports off, then stage the copy.
async fn clone(url: &str) -> Result<String> {
    let ok = url.starts_with("https://") || url.starts_with("ssh://") || (url.starts_with("git@") && url.contains(':'));
    ensure!(ok && !url.starts_with('-'), "只支持 https:// 或 ssh 的 git 地址");
    let name = url.trim_end_matches(".git").rsplit(['/', ':']).next().unwrap_or("skill").to_string();
    let tmp = std::env::temp_dir().join(format!("loop-git-{}-{}", std::process::id(), name));
    let _ = std::fs::remove_dir_all(&tmp);
    let out = tokio::time::timeout(
        Duration::from_secs(120),
        tokio::process::Command::new("git")
            .args(["-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always"])
            .args(["clone", "--depth", "1", "--single-branch", "--no-tags", "--", url])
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
        bail!("git 下载失败：{}", String::from_utf8_lossy(&out.stderr).lines().last().unwrap_or("").trim());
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
        assert_eq!(normalize("https://github.com/o/r"), ("https://github.com/o/r.git".into(), true));
        assert_eq!(normalize("https://github.com/o/r/tree/main/skills"), ("https://github.com/o/r.git".into(), true));
        assert_eq!(normalize("https://github.com/o/r/blob/main/a/SKILL.md"), ("https://raw.githubusercontent.com/o/r/main/a/SKILL.md".into(), false));
        assert_eq!(normalize("https://example.com/pack.zip"), ("https://example.com/pack.zip".into(), false));
        assert_eq!(normalize("git@github.com:o/r.git"), ("git@github.com:o/r.git".into(), true));
    }
}
