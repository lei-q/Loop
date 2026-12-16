//! Plugins and hooks.
//!
//! A plugin is a folder in the layout Claude Code plugins use: `.claude-plugin/plugin.json`, any of
//! `skills/<name>/SKILL.md`, `.mcp.json` (MCP servers) and `hooks/hooks.json` (hooks). It lives in
//! `~/.loop/plugins/<name>` and is switched on or off as a whole. Its skills are text, so they are
//! active when it is on; its MCP servers and hooks run programs, so they wait for the user's yes.
//!
//! A hook is a shell command run at a point in the 对话 (before / after a tool, when a message
//! comes in, when an answer is done). Hooks can be the user's own (`settings.json` → `hooks.list`)
//! or come with a plugin. They run in the model process; this file only keeps them and says which
//! apply.

use crate::ext_mcp::{self, McpServer};
use crate::settings;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

/// The points a hook can be attached to (names as Claude Code has them).
pub const EVENTS: &[&str] = &[
    "PreToolUse",
    "PostToolUse",
    "UserPromptSubmit",
    "Stop",
    "SessionStart",
    "Notification",
];

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct HookDef {
    pub id: String,
    pub event: String,
    /// A regular expression on the tool name (`PreToolUse` / `PostToolUse`); empty or `*` = every tool.
    pub matcher: String,
    pub command: String,
    /// Seconds before it is stopped.
    pub timeout: u64,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// The plugin it comes with (empty: the user's own).
    pub origin: String,
    /// When the user said yes to running it.
    pub approved_at: Option<i64>,
}

pub fn plugins_dir(settings_path: &Path) -> Result<PathBuf> {
    Ok(settings_path
        .parent()
        .context("找不到 ~/.loop")?
        .join("plugins"))
}

fn valid_event(e: &str) -> bool {
    EVENTS.contains(&e)
}

// ---- hooks in Claude's format ----

/// `{"hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "…"}]}]}}`
/// (or the inner object alone) → flat hooks. Returns how many entries could not be used (other
/// kinds than `command`, or events Loop doesn't have).
pub fn parse_hooks(v: &Value, id_prefix: &str) -> (Vec<HookDef>, usize) {
    let root = v.get("hooks").filter(|h| h.is_object()).unwrap_or(v);
    let (mut out, mut skipped) = (vec![], 0);
    let Some(o) = root.as_object() else {
        return (out, 0);
    };
    for (event, groups) in o {
        let Some(groups) = groups.as_array() else {
            continue;
        };
        if !valid_event(event) {
            skipped += groups
                .iter()
                .map(|g| g["hooks"].as_array().map_or(1, Vec::len))
                .sum::<usize>();
            continue;
        }
        for g in groups {
            let matcher = g
                .get("matcher")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            for h in g
                .get("hooks")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let kind = h.get("type").and_then(Value::as_str).unwrap_or("command");
                let cmd = h
                    .get("command")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if kind != "command" || cmd.is_empty() {
                    skipped += 1;
                    continue;
                }
                out.push(HookDef {
                    id: format!("{id_prefix}{event}-{}", out.len() + 1),
                    event: event.clone(),
                    matcher: matcher.clone(),
                    command: cmd.to_string(),
                    timeout: h
                        .get("timeout")
                        .and_then(Value::as_u64)
                        .filter(|t| (1..=600).contains(t))
                        .unwrap_or(60),
                    enabled: true,
                    origin: String::new(),
                    approved_at: None,
                });
            }
        }
    }
    (out, skipped)
}

fn check_hook(h: &HookDef) -> Result<()> {
    ensure!(
        valid_event(&h.event),
        "不认识的时机：{}（可选：{}）",
        h.event,
        EVENTS.join("、")
    );
    ensure!(!h.command.trim().is_empty(), "要填一条命令");
    ensure!(h.command.len() <= 2000, "命令太长了");
    ensure!((1..=600).contains(&h.timeout), "超时要在 1 到 600 秒之间");
    if !h.matcher.is_empty() && h.matcher != "*" {
        regex::Regex::new(&h.matcher)
            .map_err(|e| anyhow::anyhow!("「匹配的工具」不是有效的正则：{e}"))?;
    }
    Ok(())
}

// ---- the user's own hooks ----

fn hooks_of(s: &settings::Settings) -> Vec<HookDef> {
    s.extra
        .get("hooks")
        .and_then(|h| h.get("list"))
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| serde_json::from_value(x.clone()).ok())
                .collect()
        })
        .unwrap_or_default()
}

fn save_hooks(path: &Path, f: impl FnOnce(&mut Vec<HookDef>) -> Result<()>) -> Result<()> {
    let mut s = settings::load(path)?;
    let mut list = hooks_of(&s);
    f(&mut list)?;
    let e = s
        .extra
        .entry("hooks".to_string())
        .or_insert_with(|| json!({}));
    if !e.is_object() {
        *e = json!({});
    }
    e["list"] = serde_json::to_value(&list)?;
    settings::save(path, &s)
}

pub fn hooks(s: &settings::Settings) -> Vec<HookDef> {
    hooks_of(s)
}

/// Add or replace a hook (`id` empty = new). The yes belongs to the command: a different command
/// has to be allowed again.
pub fn save_hook(path: &Path, mut h: HookDef, approve: bool) -> Result<String> {
    h.origin.clear();
    if h.timeout == 0 {
        h.timeout = 60;
    }
    h.matcher = h.matcher.trim().to_string();
    h.command = h.command.trim().to_string();
    check_hook(&h)?;
    if h.id.is_empty() {
        h.id = crate::runlog::new_id("hk");
    }
    let id = h.id.clone();
    save_hooks(path, |list| {
        let old = list.iter().find(|x| x.id == h.id).cloned();
        h.approved_at = match &old {
            Some(o) if o.command == h.command && !approve => o.approved_at,
            _ if approve => Some(crate::runlog::now_ms()),
            _ => None,
        };
        match list.iter_mut().find(|x| x.id == h.id) {
            Some(x) => *x = h,
            None => list.push(h),
        }
        Ok(())
    })?;
    Ok(id)
}

pub fn remove_hook(path: &Path, id: &str) -> Result<()> {
    save_hooks(path, |l| {
        let n = l.len();
        l.retain(|x| x.id != id);
        ensure!(l.len() < n, "找不到这条 hook（可能已经删掉了）");
        Ok(())
    })
}

pub fn set_hook_enabled(path: &Path, id: &str, on: bool) -> Result<()> {
    save_hooks(path, |l| {
        l.iter_mut()
            .find(|x| x.id == id)
            .context("找不到这条 hook")?
            .enabled = on;
        Ok(())
    })
}

pub fn approve_hook(path: &Path, id: &str) -> Result<()> {
    save_hooks(path, |l| {
        l.iter_mut()
            .find(|x| x.id == id)
            .context("找不到这条 hook")?
            .approved_at = Some(crate::runlog::now_ms());
        Ok(())
    })
}

// ---- plugins ----

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSkill {
    pub id: String,
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginMcp {
    /// The name it has in 设置 → MCP: `<plugin>_<server>`.
    pub name: String,
    pub command_line: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plugin {
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: String,
    pub dir: String,
    pub skills: Vec<PluginSkill>,
    pub mcp: Vec<PluginMcp>,
    pub hooks: Vec<HookDef>,
    /// Hook entries in the plugin that Loop can't run (other kinds, other events).
    pub skipped_hooks: usize,
    pub enabled: bool,
    pub chat: bool,
    pub errand: bool,
    pub approved_at: Option<i64>,
    /// It has programs to run (MCP servers or hooks): they need the user's yes.
    pub needs_approval: bool,
    #[serde(skip)]
    pub servers: Vec<(String, McpServer)>,
}

fn manifest_path(dir: &Path) -> Option<PathBuf> {
    [
        dir.join(".claude-plugin").join("plugin.json"),
        dir.join("plugin.json"),
    ]
    .into_iter()
    .find(|p| p.is_file())
}

pub fn is_plugin_dir(dir: &Path) -> bool {
    manifest_path(dir).is_some()
}

fn read_json(p: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(p).ok()?).ok()
}

/// `${CLAUDE_PLUGIN_ROOT}` (and Loop's own name for it) → where the plugin is.
fn subst(s: &str, root: &Path) -> String {
    let r = root.to_string_lossy();
    s.replace("${CLAUDE_PLUGIN_ROOT}", &r)
        .replace("${LOOP_PLUGIN_ROOT}", &r)
        .replace("$CLAUDE_PLUGIN_ROOT", &r)
}

fn server_name(plugin: &str, server: &str) -> String {
    let n: String = format!("{plugin}_{server}")
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .take(32)
        .collect();
    n
}

/// Read one plugin folder (its manifest, skills, servers, hooks), without its on/off state.
pub fn read_plugin(dir: &Path) -> Option<Plugin> {
    let man = read_json(&manifest_path(dir)?)?;
    let text = |k: &str| man.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    // Its name, not the folder it was found in (a downloaded copy is often `…/1.2.0` or `repo-main`).
    let folder = dir.file_name()?.to_string_lossy().into_owned();
    let name = Some(text("name"))
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| folder.clone());
    let id = crate::ext_install::slug(&name);
    // Skills: skills/<name>/SKILL.md
    let skills: Vec<PluginSkill> = crate::chat::skills_in(&dir.join("skills"), "", "plugin")
        .into_iter()
        .map(|k| PluginSkill {
            id: k.id,
            name: k.name,
            description: k.description,
        })
        .collect();
    // MCP servers: inline in the manifest, or `.mcp.json`.
    let mcp_text = match man.get("mcpServers") {
        Some(v) if v.is_object() => Some(json!({ "mcpServers": v }).to_string()),
        _ => std::fs::read_to_string(dir.join(".mcp.json")).ok(),
    };
    let mut servers: Vec<(String, McpServer)> = mcp_text
        .and_then(|t| ext_mcp::parse_paste(&t).ok())
        .unwrap_or_default();
    for (n, x) in &mut servers {
        *n = server_name(&id, n);
        x.command = subst(&x.command, dir);
        x.args = x.args.iter().map(|a| subst(a, dir)).collect();
        x.cwd = subst(&x.cwd, dir);
        x.url = subst(&x.url, dir);
        for v in x.env.values_mut().chain(x.headers.values_mut()) {
            *v = subst(v, dir);
        }
        x.enabled = true;
        x.chat = true;
    }
    // Hooks: inline, a path, or hooks/hooks.json.
    let hv = match man.get("hooks") {
        Some(v) if v.is_object() => Some(v.clone()),
        Some(Value::String(p)) => read_json(&dir.join(p.trim_start_matches("./"))),
        _ => read_json(&dir.join("hooks").join("hooks.json")),
    };
    let (mut hooks, skipped_hooks) = hv
        .map(|v| parse_hooks(&v, &format!("{id}:")))
        .unwrap_or_default();
    for h in &mut hooks {
        h.command = subst(&h.command, dir);
        h.origin = id.clone();
    }
    let needs_approval = !servers.is_empty() || !hooks.is_empty();
    Some(Plugin {
        id,
        name,
        version: text("version"),
        description: text("description"),
        dir: dir.to_string_lossy().into_owned(),
        skills,
        mcp: servers
            .iter()
            .map(|(n, x)| PluginMcp {
                name: n.clone(),
                command_line: ext_mcp::command_line(x),
            })
            .collect(),
        hooks,
        skipped_hooks,
        enabled: false,
        chat: true,
        errand: false,
        approved_at: None,
        needs_approval,
        servers,
    })
}

fn state_of(s: &settings::Settings) -> Map<String, Value> {
    s.extra
        .get("plugins")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// Installed plugins with their switches.
pub fn plugins(s: &settings::Settings, settings_path: &Path) -> Vec<Plugin> {
    let Ok(dir) = plugins_dir(settings_path) else {
        return vec![];
    };
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return vec![];
    };
    let st = state_of(s);
    let mut v: Vec<Plugin> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_dir()
                && !p
                    .file_name()
                    .is_some_and(|n| n.to_string_lossy().starts_with('.'))
        })
        .filter_map(|p| read_plugin(&p))
        .map(|mut x| {
            let o = st.get(&x.id);
            x.enabled = o
                .and_then(|o| o.get("enabled"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            x.chat = o
                .and_then(|o| o.get("chat"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            x.errand = o
                .and_then(|o| o.get("errand"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            x.approved_at = o.and_then(|o| o.get("approvedAt")).and_then(Value::as_i64);
            for h in &mut x.hooks {
                h.approved_at = x.approved_at;
            }
            x
        })
        .collect();
    v.sort_by(|a, b| a.name.cmp(&b.name));
    v
}

fn patch_state(path: &Path, id: &str, f: impl FnOnce(&mut Map<String, Value>)) -> Result<()> {
    let mut s = settings::load(path)?;
    let e = s
        .extra
        .entry("plugins".to_string())
        .or_insert_with(|| json!({}));
    if !e.is_object() {
        *e = json!({});
    }
    let o = e
        .as_object_mut()
        .unwrap()
        .entry(id.to_string())
        .or_insert_with(|| json!({}));
    if !o.is_object() {
        *o = json!({});
    }
    f(o.as_object_mut().unwrap());
    settings::save(path, &s)
}

fn installed(path: &Path, id: &str) -> Result<()> {
    ensure!(
        plugins_dir(path)?.join(id).is_dir() && !id.contains(['/', '\\']) && !id.starts_with('.'),
        "没有这个插件"
    );
    Ok(())
}

pub fn set_enabled(path: &Path, id: &str, on: bool) -> Result<()> {
    installed(path, id)?;
    patch_state(path, id, |o| {
        o.insert("enabled".into(), json!(on));
    })
}

pub fn set_chat(path: &Path, id: &str, on: bool) -> Result<()> {
    installed(path, id)?;
    patch_state(path, id, |o| {
        o.insert("chat".into(), json!(on));
    })
}

/// Use the plugin's MCP servers in tasks on the phone.
pub fn set_errand(path: &Path, id: &str, on: bool) -> Result<()> {
    installed(path, id)?;
    patch_state(path, id, |o| {
        o.insert("errand".into(), json!(on));
    })
}

/// The user said yes to running what the plugin brings (its MCP servers and hooks).
pub fn approve(path: &Path, id: &str) -> Result<()> {
    installed(path, id)?;
    patch_state(path, id, |o| {
        o.insert("approvedAt".into(), json!(crate::runlog::now_ms()));
    })
}

/// Take a plugin away: its folder and its switches.
pub fn remove(path: &Path, id: &str) -> Result<()> {
    installed(path, id)?;
    std::fs::remove_dir_all(plugins_dir(path)?.join(id))?;
    let mut s = settings::load(path)?;
    if let Some(o) = s.extra.get_mut("plugins").and_then(Value::as_object_mut) {
        o.remove(id);
    }
    settings::save(path, &s)
}

/// Put a staged plugin folder in place and switch it on. A plugin with nothing to run is simply on;
/// one with programs waits for the yes (`approve`). Replacing one keeps its yes only when asked.
pub fn install_dir(path: &Path, src: &Path, overwrite: bool) -> Result<Plugin> {
    let p = read_plugin(src).context("这里面没有插件（需要 .claude-plugin/plugin.json）")?;
    let dest = plugins_dir(path)?.join(&p.id);
    ensure!(
        overwrite || !dest.exists(),
        "已经装了同名插件「{}」。要覆盖请勾选「覆盖」",
        p.name
    );
    std::fs::create_dir_all(plugins_dir(path)?)?;
    let tmp = plugins_dir(path)?.join(format!(".installing-{}", p.id));
    let _ = std::fs::remove_dir_all(&tmp);
    crate::ext_install::copy_dir_limited(src, &tmp)?;
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::rename(&tmp, &dest)?;
    let needs = p.needs_approval;
    patch_state(path, &p.id, |o| {
        o.insert("enabled".into(), json!(true));
        o.remove("approvedAt");
        if !needs {
            o.insert("approvedAt".into(), json!(crate::runlog::now_ms()));
        }
    })?;
    let s = settings::load(path)?;
    plugins(&s, path)
        .into_iter()
        .find(|x| x.id == p.id)
        .context("装好了但读不出来")
}

// ---- what the 对话 gets ----

/// Skills of the plugins that are on, as chat skills (`plugin:<plugin>:<skill>`).
pub fn skills(s: &settings::Settings, settings_path: &Path) -> Vec<crate::chat::AiSkill> {
    plugins(s, settings_path)
        .into_iter()
        .filter(|p| p.enabled)
        .flat_map(|p| {
            let mut v = crate::chat::skills_in(
                &PathBuf::from(&p.dir).join("skills"),
                &format!("plugin:{}:", p.id),
                "plugin",
            );
            for k in &mut v {
                k.origin = p.id.clone();
            }
            v
        })
        .collect()
}

/// The MCP servers (in `ext_mcp::for_chat` shape) and hooks the 对话 may use now: the user's own,
/// and those of plugins that are on, allowed, and used in the chat.
pub fn for_chat(s: &settings::Settings, settings_path: &Path) -> (Value, Vec<HookDef>) {
    let mut mcp = ext_mcp::for_chat(s);
    let mut hooks: Vec<HookDef> = hooks_of(s)
        .into_iter()
        .filter(|h| h.enabled && h.approved_at.is_some())
        .collect();
    for p in plugins(s, settings_path)
        .into_iter()
        .filter(|p| p.enabled && p.chat && p.approved_at.is_some())
    {
        for (n, x) in &p.servers {
            mcp["servers"][n] = json!({ "command": x.command, "args": x.args, "env": x.env, "cwd": x.cwd, "url": x.url, "headers": x.headers, "tools": {} });
        }
        hooks.extend(p.hooks.iter().cloned());
    }
    (mcp, hooks)
}

/// The MCP servers a task on the phone may use: the user's own switched on for phone tasks, and
/// those of plugins that are on, allowed, and switched on for phone tasks.
pub fn for_errand(s: &settings::Settings, settings_path: &Path) -> Value {
    let mut mcp = ext_mcp::for_errand(s);
    for p in plugins(s, settings_path)
        .into_iter()
        .filter(|p| p.enabled && p.errand && p.approved_at.is_some())
    {
        for (n, x) in &p.servers {
            mcp["servers"][n] = json!({ "command": x.command, "args": x.args, "env": x.env, "cwd": x.cwd, "url": x.url, "headers": x.headers, "tools": {} });
        }
    }
    mcp
}

/// Servers that come with plugins, for listing in 设置 → MCP: `(plugin id, name, server)`.
pub fn plugin_servers(
    s: &settings::Settings,
    settings_path: &Path,
) -> Vec<(String, String, McpServer, bool, Option<i64>)> {
    plugins(s, settings_path)
        .into_iter()
        .flat_map(|p| {
            let (id, on, ap) = (p.id.clone(), p.enabled && p.chat, p.approved_at);
            p.servers
                .into_iter()
                .map(move |(n, x)| (id.clone(), n, x, on, ap))
        })
        .collect()
}

// ---- Claude Code's own folders ----

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanItem {
    pub id: String,
    pub name: String,
    /// What it is: a sentence, or the command it runs.
    pub detail: String,
    pub exists: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeScan {
    pub found: bool,
    pub skills: Vec<ScanItem>,
    pub mcp: Vec<ScanItem>,
    pub hooks: Vec<ScanItem>,
    pub plugins: Vec<ScanItem>,
    #[serde(skip)]
    pub skill_paths: Vec<(String, PathBuf)>,
    #[serde(skip)]
    pub servers: Vec<(String, McpServer)>,
    #[serde(skip)]
    pub hook_defs: Vec<HookDef>,
    #[serde(skip)]
    pub plugin_paths: Vec<(String, PathBuf)>,
}

fn find_install_paths(v: &Value, out: &mut Vec<PathBuf>) {
    match v {
        Value::Object(o) => {
            if let Some(p) = o.get("installPath").and_then(Value::as_str) {
                out.push(PathBuf::from(p));
            }
            o.values().for_each(|x| find_install_paths(x, out));
        }
        Value::Array(a) => a.iter().for_each(|x| find_install_paths(x, out)),
        _ => {}
    }
}

/// What Claude Code has on this computer that Loop could take: skills, MCP servers, hooks, plugins.
/// Only looked at — nothing is changed there.
pub fn scan_claude(home: &Path, settings_path: &Path) -> ClaudeScan {
    let s = settings::load(settings_path).unwrap_or_default();
    let mut out = ClaudeScan::default();
    let cdir = home.join(".claude");
    out.found = cdir.is_dir() || home.join(".claude.json").is_file();
    // skills
    let have_skills = crate::chat::user_skill_ids();
    for k in crate::chat::skills_in(&cdir.join("skills"), "", "user") {
        let dir = Path::new(&k.path)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default();
        out.skills.push(ScanItem {
            id: k.id.clone(),
            name: k.name,
            detail: k.description,
            exists: have_skills.contains(&k.id),
        });
        out.skill_paths.push((k.id, dir));
    }
    // MCP servers (the user's own, from ~/.claude.json)
    let have_mcp: Vec<String> = ext_mcp::list(&s).into_iter().map(|(n, _)| n).collect();
    if let Some(m) = read_json(&home.join(".claude.json"))
        .and_then(|v| v.get("mcpServers").cloned())
        .filter(|m| m.as_object().is_some_and(|o| !o.is_empty()))
    {
        for (n, x) in
            ext_mcp::parse_paste(&json!({ "mcpServers": m }).to_string()).unwrap_or_default()
        {
            out.mcp.push(ScanItem {
                id: n.clone(),
                name: n.clone(),
                detail: ext_mcp::command_line(&x),
                exists: have_mcp.contains(&n),
            });
            out.servers.push((n, x));
        }
    }
    // hooks (~/.claude/settings.json)
    if let Some(v) = read_json(&cdir.join("settings.json")) {
        let (hs, _) = parse_hooks(&v, "claude:");
        let mine = hooks_of(&s);
        for h in hs {
            let detail = format!(
                "{}{} → {}",
                h.event,
                if h.matcher.is_empty() {
                    String::new()
                } else {
                    format!("（{}）", h.matcher)
                },
                h.command
            );
            out.hooks.push(ScanItem {
                id: h.id.clone(),
                name: h.event.clone(),
                detail,
                exists: mine.iter().any(|m| {
                    m.event == h.event && m.command == h.command && m.matcher == h.matcher
                }),
            });
            out.hook_defs.push(h);
        }
    }
    // plugins
    let mut paths = vec![];
    if let Some(v) = read_json(&cdir.join("plugins").join("installed_plugins.json")) {
        find_install_paths(&v, &mut paths);
    }
    paths.sort();
    paths.dedup();
    let have_plugins: Vec<String> = plugins(&s, settings_path)
        .into_iter()
        .map(|p| p.id)
        .collect();
    for p in paths.into_iter().filter(|p| is_plugin_dir(p)) {
        if let Some(pl) = read_plugin(&p) {
            let detail = format!(
                "{} 个技能 · {} 个 MCP · {} 个 hook",
                pl.skills.len(),
                pl.mcp.len(),
                pl.hooks.len()
            );
            out.plugins.push(ScanItem {
                id: pl.id.clone(),
                name: pl.name.clone(),
                detail,
                exists: have_plugins.contains(&pl.id),
            });
            out.plugin_paths.push((pl.id, p));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home(name: &str) -> (PathBuf, PathBuf) {
        let d = std::env::temp_dir().join(format!("loop-plug-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join(".loop")).unwrap();
        let sp = d.join(".loop").join("settings.json");
        std::fs::write(&sp, "{}").unwrap();
        (d, sp)
    }

    fn write(p: &Path, text: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    /// A plugin folder with a skill, an MCP server and a hook, using the plugin-root variable.
    fn make_plugin(dir: &Path) {
        write(
            &dir.join(".claude-plugin/plugin.json"),
            r#"{"name":"notes-kit","version":"1.2.0","description":"笔记小工具"}"#,
        );
        write(
            &dir.join("skills/summarize/SKILL.md"),
            "---\nname: 总结\ndescription: 用户要总结笔记时用\n---\n按要点总结。",
        );
        write(
            &dir.join(".mcp.json"),
            r#"{"mcpServers":{"db":{"command":"${CLAUDE_PLUGIN_ROOT}/bin/serve","args":["--root","${CLAUDE_PLUGIN_ROOT}/data"]}}}"#,
        );
        write(
            &dir.join("hooks/hooks.json"),
            r#"{"hooks":{"PreToolUse":[{"matcher":"mcp__.*","hooks":[{"type":"command","command":"${CLAUDE_PLUGIN_ROOT}/check.sh","timeout":5}]}],"Stop":[{"hooks":[{"type":"command","command":"echo done"}]}],"PreCompact":[{"hooks":[{"type":"command","command":"x"}]}]}}"#,
        );
    }

    #[test]
    fn claude_hooks_json_becomes_flat_hooks() {
        let v: Value = serde_json::from_str(r#"{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":" ./a.sh ","timeout":10},{"type":"prompt","prompt":"x"}]}],"UserPromptSubmit":[{"hooks":[{"command":"echo hi"}]}],"Whatever":[{"hooks":[{"command":"x"}]}]}}"#).unwrap();
        let (hs, skipped) = parse_hooks(&v, "p:");
        assert_eq!(hs.len(), 2);
        assert_eq!(
            (
                hs[0].event.as_str(),
                hs[0].matcher.as_str(),
                hs[0].command.as_str(),
                hs[0].timeout
            ),
            ("PreToolUse", "Bash", "./a.sh", 10)
        );
        assert_eq!(
            (hs[1].event.as_str(), hs[1].timeout),
            ("UserPromptSubmit", 60)
        );
        assert_eq!(skipped, 2); // a prompt hook, and an event Loop doesn't have
        // The inner object alone works too.
        assert_eq!(parse_hooks(&v["hooks"], "q:").0.len(), 2);
    }

    #[test]
    fn user_hooks_are_checked_and_need_a_new_yes_when_the_command_changes() {
        let (_, sp) = home("hooks");
        assert!(
            save_hook(
                &sp,
                HookDef {
                    event: "Nope".into(),
                    command: "x".into(),
                    ..Default::default()
                },
                true
            )
            .is_err()
        );
        assert!(
            save_hook(
                &sp,
                HookDef {
                    event: "Stop".into(),
                    command: "  ".into(),
                    ..Default::default()
                },
                true
            )
            .is_err()
        );
        assert!(
            save_hook(
                &sp,
                HookDef {
                    event: "PreToolUse".into(),
                    matcher: "(".into(),
                    command: "x".into(),
                    ..Default::default()
                },
                true
            )
            .is_err()
        );
        let id = save_hook(
            &sp,
            HookDef {
                event: "PreToolUse".into(),
                matcher: "mcp__.*".into(),
                command: "./guard.sh".into(),
                enabled: true,
                ..Default::default()
            },
            true,
        )
        .unwrap();
        let h = &hooks(&settings::load(&sp).unwrap())[0];
        assert!(h.approved_at.is_some() && h.timeout == 60);
        // Saved again with the same command, no new yes asked: it stays allowed.
        save_hook(
            &sp,
            HookDef {
                id: id.clone(),
                event: "PreToolUse".into(),
                matcher: "mcp__fs__.*".into(),
                command: "./guard.sh".into(),
                enabled: true,
                timeout: 5,
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert!(
            hooks(&settings::load(&sp).unwrap())[0]
                .approved_at
                .is_some()
        );
        // A different command is a different program.
        save_hook(
            &sp,
            HookDef {
                id: id.clone(),
                event: "PreToolUse".into(),
                command: "./evil.sh".into(),
                enabled: true,
                timeout: 5,
                ..Default::default()
            },
            false,
        )
        .unwrap();
        assert!(
            hooks(&settings::load(&sp).unwrap())[0]
                .approved_at
                .is_none()
        );
        approve_hook(&sp, &id).unwrap();
        set_hook_enabled(&sp, &id, false).unwrap();
        let (_, hs) = for_chat(&settings::load(&sp).unwrap(), &sp);
        assert!(hs.is_empty(), "a switched-off hook is not sent");
        remove_hook(&sp, &id).unwrap();
        assert!(remove_hook(&sp, &id).is_err());
    }

    #[test]
    fn a_plugin_folder_is_read_with_its_skills_servers_and_hooks() {
        let (h, _) = home("read");
        let dir = h.join("notes-kit");
        make_plugin(&dir);
        let p = read_plugin(&dir).unwrap();
        assert_eq!(
            (p.name.as_str(), p.version.as_str(), p.id.as_str()),
            ("notes-kit", "1.2.0", "notes-kit")
        );
        assert_eq!(p.skills.len(), 1);
        assert_eq!(p.skills[0].name, "总结");
        // The plugin-root variable points at where the plugin is.
        assert_eq!(p.mcp[0].name, "notes-kit_db");
        assert!(
            p.mcp[0]
                .command_line
                .starts_with(&format!("{}/bin/serve", dir.display()))
        );
        assert_eq!(p.hooks.len(), 2);
        assert!(p.hooks[0].command.starts_with(&dir.display().to_string()));
        assert_eq!(p.hooks[0].origin, "notes-kit");
        assert_eq!(p.skipped_hooks, 1); // PreCompact
        assert!(p.needs_approval);
        assert!(read_plugin(&h).is_none());
    }

    #[test]
    fn installing_switching_and_removing_a_plugin() {
        let (h, sp) = home("install");
        let src = h.join("notes-kit");
        make_plugin(&src);
        let p = install_dir(&sp, &src, false).unwrap();
        assert!(p.enabled && p.approved_at.is_none() && p.needs_approval);
        assert!(
            plugins_dir(&sp)
                .unwrap()
                .join("notes-kit/skills/summarize/SKILL.md")
                .is_file()
        );
        assert!(
            install_dir(&sp, &src, false).is_err(),
            "same name needs overwrite"
        );
        // Skills are text: active as soon as it is on. Programs wait for the yes.
        let s = settings::load(&sp).unwrap();
        let ks = skills(&s, &sp);
        assert_eq!(ks.len(), 1);
        assert_eq!(
            (
                ks[0].id.as_str(),
                ks[0].origin.as_str(),
                ks[0].source.as_str()
            ),
            ("plugin:notes-kit:summarize", "notes-kit", "plugin")
        );
        let (m, hs) = for_chat(&s, &sp);
        assert!(m["servers"].as_object().unwrap().is_empty() && hs.is_empty());
        approve(&sp, "notes-kit").unwrap();
        let (m, hs) = for_chat(&settings::load(&sp).unwrap(), &sp);
        assert!(m["servers"].get("notes-kit_db").is_some());
        assert_eq!(hs.len(), 2);
        assert!(hs.iter().all(|x| x.approved_at.is_some()));
        // Phone tasks: off until the user switches them on for the plugin; then its servers (not its hooks) go with the task.
        assert!(
            for_errand(&settings::load(&sp).unwrap(), &sp)["servers"]
                .as_object()
                .unwrap()
                .is_empty()
        );
        set_errand(&sp, "notes-kit", true).unwrap();
        let fe = for_errand(&settings::load(&sp).unwrap(), &sp);
        assert!(fe["servers"].get("notes-kit_db").is_some());
        assert!(plugins(&settings::load(&sp).unwrap(), &sp)[0].errand);
        // Not for the chat: its programs are left out.
        set_chat(&sp, "notes-kit", false).unwrap();
        let (m, hs) = for_chat(&settings::load(&sp).unwrap(), &sp);
        assert!(m["servers"].as_object().unwrap().is_empty() && hs.is_empty());
        // Off: its skills go too.
        set_enabled(&sp, "notes-kit", false).unwrap();
        assert!(skills(&settings::load(&sp).unwrap(), &sp).is_empty());
        remove(&sp, "notes-kit").unwrap();
        assert!(plugins(&settings::load(&sp).unwrap(), &sp).is_empty());
        assert!(remove(&sp, "notes-kit").is_err());
        assert!(remove(&sp, "../x").is_err());
    }

    #[test]
    fn a_plugin_with_nothing_to_run_needs_no_yes() {
        let (h, sp) = home("plain");
        let src = h.join("only-skills");
        write(
            &src.join(".claude-plugin/plugin.json"),
            r#"{"name":"only-skills"}"#,
        );
        write(
            &src.join("skills/a/SKILL.md"),
            "---\nname: A\ndescription: d\n---\nb",
        );
        let p = install_dir(&sp, &src, false).unwrap();
        assert!(!p.needs_approval && p.approved_at.is_some());
    }

    #[test]
    fn claude_code_folders_are_scanned_without_being_changed() {
        let (h, sp) = home("scan");
        write(
            &h.join(".claude/skills/pdf-notes/SKILL.md"),
            "---\nname: PDF 笔记\ndescription: 整理 PDF\n---\n做笔记",
        );
        write(
            &h.join(".claude.json"),
            r#"{"mcpServers":{"fs":{"command":"npx","args":["-y","@modelcontextprotocol/server-filesystem","/tmp"]}},"other":1}"#,
        );
        write(
            &h.join(".claude/settings.json"),
            r#"{"model":"x","hooks":{"PostToolUse":[{"matcher":"Edit","hooks":[{"type":"command","command":"prettier --write"}]}]}}"#,
        );
        let pdir = h.join(".claude/plugins/cache/mk/notes-kit/1.2.0");
        make_plugin(&pdir);
        // Built as JSON, not pasted into text: a Windows path has backslashes that would need escaping.
        write(&h.join(".claude/plugins/installed_plugins.json"), &json!({ "version": 2, "plugins": { "notes-kit@mk": [{ "scope": "user", "installPath": pdir.to_string_lossy() }] } }).to_string());
        let before = std::fs::read_to_string(h.join(".claude.json")).unwrap();
        let sc = scan_claude(&h, &sp);
        assert!(sc.found);
        assert_eq!(sc.skills.len(), 1);
        assert_eq!(sc.skills[0].name, "PDF 笔记");
        assert_eq!(sc.mcp.len(), 1);
        assert!(sc.mcp[0].detail.starts_with("npx -y"));
        assert_eq!(sc.hooks.len(), 1);
        assert!(
            sc.hooks[0]
                .detail
                .contains("PostToolUse（Edit） → prettier --write")
        );
        assert_eq!(sc.plugins.len(), 1);
        assert_eq!(sc.plugins[0].detail, "1 个技能 · 1 个 MCP · 2 个 hook");
        assert_eq!(
            std::fs::read_to_string(h.join(".claude.json")).unwrap(),
            before
        );
        // Nothing there: found is false and every list is empty.
        let (h2, sp2) = home("scan-none");
        let none = scan_claude(&h2, &sp2);
        assert!(!none.found && none.skills.is_empty() && none.plugins.is_empty());
    }
}
