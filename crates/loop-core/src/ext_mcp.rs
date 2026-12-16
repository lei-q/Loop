//! MCP servers the user added (设置 → MCP): where they are kept, how pasted text becomes one,
//! what the UI may see of them, and what the model process is told.
//!
//! They live in `settings.json` under `mcp.servers.<name>`, in the shape other MCP clients share
//! (`command` / `args` / `env`, or `url` / `headers`) plus Loop's own fields. Keys and tokens in
//! `env` / `headers` are stored like the model API keys (the file is readable only by this user)
//! and the UI only ever gets them masked.

use crate::settings::{self, Settings};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// What a masked value looks like in the UI; sending it back means "keep what is saved".
pub const MASK: &str = "••••••";

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct McpServer {
    pub description: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: String,
    /// A remote server (Streamable HTTP) instead of a local program.
    pub url: String,
    pub headers: BTreeMap<String, String>,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Where it may be used: the 对话, and tasks on the phones (not yet).
    #[serde(default = "yes")]
    pub chat: bool,
    pub errand: bool,
    /// When the user said yes to running it. Nothing connects before this is set.
    pub approved_at: Option<i64>,
    /// The user's own say on how risky a tool is: `read` | `write` | `exec`.
    pub tools: BTreeMap<String, String>,
}

fn yes() -> bool {
    true
}

pub fn valid_name(n: &str) -> bool {
    !n.is_empty()
        && n.len() <= 32
        && n.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn servers_of(s: &Settings) -> Map<String, Value> {
    s.extra
        .get("mcp")
        .and_then(|m| m.get("servers"))
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

/// All servers, by name.
pub fn list(s: &Settings) -> Vec<(String, McpServer)> {
    servers_of(s)
        .into_iter()
        .filter_map(|(n, v)| Some((n, serde_json::from_value::<McpServer>(v).ok()?)))
        .collect()
}

fn write_servers(s: &mut Settings, servers: Map<String, Value>) {
    let entry = s
        .extra
        .entry("mcp".to_string())
        .or_insert_with(|| json!({}));
    if !entry.is_object() {
        *entry = json!({});
    }
    entry["servers"] = Value::Object(servers);
}

/// Edit the saved servers: load, change, save.
fn edit(path: &Path, f: impl FnOnce(&mut Map<String, Value>) -> Result<()>) -> Result<()> {
    let mut s = settings::load(path)?;
    let mut m = servers_of(&s);
    f(&mut m)?;
    write_servers(&mut s, m);
    settings::save(path, &s)
}

fn to_value(x: &McpServer) -> Value {
    serde_json::to_value(x).unwrap_or(Value::Null)
}

/// Add or replace a server. Values still showing the mask keep what was saved; a changed command
/// or address needs the user's yes again.
pub fn upsert(path: &Path, name: &str, mut x: McpServer) -> Result<()> {
    ensure!(
        valid_name(name),
        "名字只能用字母、数字、- 和 _（最多 32 个字）"
    );
    ensure!(
        !x.command.trim().is_empty() || !x.url.trim().is_empty(),
        "要填启动命令，或者服务地址"
    );
    ensure!(
        x.command.trim().is_empty() || x.url.trim().is_empty(),
        "启动命令和服务地址只能填一个"
    );
    if !x.url.is_empty() {
        ensure!(
            x.url.starts_with("https://")
                || x.url.starts_with("http://localhost")
                || x.url.starts_with("http://127.0.0.1"),
            "服务地址要以 https:// 开头（本机的可以用 http://localhost）"
        );
    }
    edit(path, |m| {
        if let Some(old) = m
            .get(name)
            .and_then(|v| serde_json::from_value::<McpServer>(v.clone()).ok())
        {
            for (k, v) in x.env.iter_mut() {
                if v == MASK {
                    *v = old.env.get(k).cloned().unwrap_or_default();
                }
            }
            for (k, v) in x.headers.iter_mut() {
                if v == MASK {
                    *v = old.headers.get(k).cloned().unwrap_or_default();
                }
            }
            let same = old.command == x.command
                && old.args == x.args
                && old.url == x.url
                && old.env == x.env
                && old.headers == x.headers
                && old.cwd == x.cwd;
            // The yes belongs to the program it was given for, never to what the UI sends back.
            x.approved_at = if same { old.approved_at } else { None };
        } else {
            x.approved_at = None;
        }
        m.insert(name.to_string(), to_value(&x));
        Ok(())
    })
}

pub fn remove(path: &Path, name: &str) -> Result<()> {
    edit(path, |m| {
        ensure!(m.remove(name).is_some(), "没有叫「{name}」的 MCP");
        Ok(())
    })
}

fn patch(path: &Path, name: &str, f: impl FnOnce(&mut Map<String, Value>)) -> Result<()> {
    edit(path, |m| {
        let v = m
            .get_mut(name)
            .with_context(|| format!("没有叫「{name}」的 MCP"))?;
        let o = v.as_object_mut().context("配置损坏了")?;
        f(o);
        Ok(())
    })
}

pub fn set_enabled(path: &Path, name: &str, on: bool) -> Result<()> {
    patch(path, name, |o| {
        o.insert("enabled".into(), json!(on));
    })
}

/// `scope`: "chat" | "errand".
pub fn set_scope(path: &Path, name: &str, scope: &str, on: bool) -> Result<()> {
    ensure!(matches!(scope, "chat" | "errand"), "不认识的范围：{scope}");
    patch(path, name, |o| {
        o.insert(scope.into(), json!(on));
    })
}

/// The user said yes to running this server.
pub fn approve(path: &Path, name: &str) -> Result<()> {
    patch(path, name, |o| {
        o.insert("approvedAt".into(), json!(crate::runlog::now_ms()));
    })
}

/// Override how risky one tool is (`level` empty: back to what the server says).
pub fn set_tool_level(path: &Path, name: &str, tool: &str, level: &str) -> Result<()> {
    ensure!(
        matches!(level, "" | "read" | "write" | "exec"),
        "不认识的级别：{level}"
    );
    patch(path, name, |o| {
        let t = o.entry("tools").or_insert_with(|| json!({}));
        if let Some(t) = t.as_object_mut() {
            if level.is_empty() {
                t.remove(tool);
            } else {
                t.insert(tool.into(), json!(level));
            }
        }
    })
}

// ---- what the UI sees ----

fn masked(m: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    m.iter()
        .map(|(k, v)| {
            (
                k.clone(),
                if v.is_empty() {
                    String::new()
                } else {
                    MASK.to_string()
                },
            )
        })
        .collect()
}

/// A server for the UI: secrets masked, plus whether its command can be found.
pub fn view(name: &str, x: &McpServer, path_env: &str) -> Value {
    let found = if x.command.is_empty() {
        None
    } else {
        which(&x.command, path_env)
    };
    json!({
        "name": name,
        "description": x.description,
        "command": x.command, "args": x.args, "cwd": x.cwd,
        "url": x.url,
        "env": masked(&x.env), "headers": masked(&x.headers),
        "enabled": x.enabled, "chat": x.chat, "errand": x.errand,
        "approvedAt": x.approved_at,
        "tools": x.tools,
        "commandFound": x.command.is_empty() || found.is_some(),
        "commandPath": found.map(|p| p.to_string_lossy().into_owned()),
    })
}

// ---- what the model process is told ----

/// The servers a place may use right now: on, approved, and switched on for that place
/// (`errand`: the phone tasks, otherwise the 对话).
fn servers_for(s: &Settings, errand: bool) -> Map<String, Value> {
    list(s)
        .into_iter()
        .filter(|(_, x)| {
            x.enabled && x.approved_at.is_some() && if errand { x.errand } else { x.chat }
        })
        .map(|(n, x)| {
            (
                n,
                json!({
                    "command": x.command, "args": x.args, "env": x.env, "cwd": x.cwd,
                    "url": x.url, "headers": x.headers, "tools": x.tools,
                }),
            )
        })
        .collect()
}

/// The servers the 对话 may use right now: on, approved, and allowed for the chat.
pub fn for_chat(s: &Settings) -> Value {
    json!({ "servers": servers_for(s, false), "always": always(s) })
}

/// The servers a task on the phone may use: switched on for phone tasks. Nobody can be asked
/// while it runs, so what the model process may do with them is decided there (only reads, and
/// what is in `always`).
pub fn for_errand(s: &Settings) -> Value {
    json!({ "servers": servers_for(s, true), "always": always(s) })
}

/// Tools the user said yes to for good: `[{server, tool}]`.
pub fn always(s: &Settings) -> Vec<Value> {
    s.extra
        .get("permissions")
        .and_then(|p| p.get("always"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

pub fn add_always(path: &Path, server: &str, tool: &str) -> Result<()> {
    let mut s = settings::load(path)?;
    let p = s
        .extra
        .entry("permissions".to_string())
        .or_insert_with(|| json!({}));
    if !p.is_object() {
        *p = json!({});
    }
    let list = p
        .as_object_mut()
        .unwrap()
        .entry("always")
        .or_insert_with(|| json!([]));
    let arr = list.as_array_mut().context("权限记录损坏了")?;
    if !arr
        .iter()
        .any(|x| x["server"] == server && x["tool"] == tool)
    {
        arr.push(json!({ "server": server, "tool": tool }));
    }
    settings::save(path, &s)
}

pub fn remove_always(path: &Path, server: &str, tool: &str) -> Result<()> {
    let mut s = settings::load(path)?;
    if let Some(arr) = s
        .extra
        .get_mut("permissions")
        .and_then(|p| p.get_mut("always"))
        .and_then(Value::as_array_mut)
    {
        arr.retain(|x| !(x["server"] == server && x["tool"] == tool));
    }
    settings::save(path, &s)
}

// ---- pasted text ----

/// Split a command line the way a shell would for simple cases: spaces, and single or double quotes.
fn split_words(s: &str) -> Result<Vec<String>> {
    let (mut out, mut cur, mut quote, mut any) = (vec![], String::new(), None::<char>, false);
    for c in s.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => cur.push(c),
            (None, '"' | '\'') => {
                quote = Some(c);
                any = true;
            }
            (None, c) if c.is_whitespace() => {
                if any || !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                    any = false;
                }
            }
            (None, c) => cur.push(c),
        }
    }
    ensure!(quote.is_none(), "引号没有配对");
    if any || !cur.is_empty() {
        out.push(cur);
    }
    Ok(out)
}

/// A name from the package or program a command runs: `npx -y @scope/server-foo` → `foo`.
fn name_from(command: &str, args: &[String]) -> String {
    let pick = args
        .iter()
        .find(|a| !a.starts_with('-') && !a.contains('/') || a.starts_with('@'))
        .or(args.first())
        .map(String::as_str)
        .unwrap_or(command);
    let base = pick.rsplit('/').next().unwrap_or(pick);
    let base = base
        .strip_prefix("server-")
        .or_else(|| base.strip_prefix("mcp-"))
        .unwrap_or(base);
    let base = base
        .strip_suffix("-mcp")
        .or_else(|| base.strip_suffix("-mcp-server"))
        .unwrap_or(base);
    let n: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(32)
        .collect();
    if n.is_empty() { "mcp".into() } else { n }
}

fn from_config(v: &Value) -> Result<McpServer> {
    let o = v.as_object().context("每个 MCP 要写成 { … } 的样子")?;
    let strs = |k: &str| -> BTreeMap<String, String> {
        o.get(k)
            .and_then(Value::as_object)
            .map(|m| {
                m.iter()
                    .map(|(k, v)| {
                        (
                            k.clone(),
                            v.as_str()
                                .map(String::from)
                                .unwrap_or_else(|| v.to_string()),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let kind = o.get("type").and_then(Value::as_str).unwrap_or("");
    ensure!(
        matches!(
            kind,
            "" | "stdio" | "http" | "streamable-http" | "streamableHttp"
        ),
        "暂不支持 {kind} 这种连接方式（支持本地命令和 Streamable HTTP）"
    );
    let x = McpServer {
        description: o
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        command: o
            .get("command")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        args: o
            .get("args")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|x| {
                        x.as_str()
                            .map(String::from)
                            .unwrap_or_else(|| x.to_string())
                    })
                    .collect()
            })
            .unwrap_or_default(),
        env: strs("env"),
        cwd: o
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        url: o
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        headers: strs("headers"),
        enabled: o.get("enabled").and_then(Value::as_bool).unwrap_or(true),
        chat: true,
        errand: false,
        approved_at: None,
        tools: BTreeMap::new(),
    };
    ensure!(
        !x.command.is_empty() || !x.url.is_empty(),
        "没有 command 也没有 url"
    );
    Ok(x)
}

/// Pasted text → servers: a `{"mcpServers": {…}}` document (as other MCP clients write it), a map
/// of name → config, one bare config, or a command line such as `npx -y @modelcontextprotocol/server-everything`.
/// Nothing is saved or run here.
pub fn parse_paste(text: &str) -> Result<Vec<(String, McpServer)>> {
    let t = text.trim();
    ensure!(!t.is_empty(), "先粘贴点内容");
    if t.starts_with('{') || t.starts_with('"') {
        // A fragment copied from the middle of a file (`"name": { … }`) is wrapped to parse.
        let v: Value = serde_json::from_str(t)
            .or_else(|_| serde_json::from_str(&format!("{{{t}}}")))
            .context("不是有效的 JSON")?;
        let root = v
            .get("mcpServers")
            .or_else(|| v.get("servers"))
            .unwrap_or(&v);
        let o = root.as_object().context("看不出里面有哪些 MCP")?;
        if o.contains_key("command") || o.contains_key("url") {
            let x = from_config(root)?;
            let n = if x.command.is_empty() {
                name_from(
                    "remote",
                    &[x.url
                        .rsplit('/')
                        .find(|s| !s.is_empty() && !s.contains('.'))
                        .unwrap_or("remote")
                        .to_string()],
                )
            } else {
                name_from(&x.command, &x.args)
            };
            return Ok(vec![(n, x)]);
        }
        let mut out = vec![];
        for (n, c) in o {
            ensure!(valid_name(n), "名字「{n}」只能用字母、数字、- 和 _");
            out.push((
                n.clone(),
                from_config(c).with_context(|| format!("「{n}」"))?,
            ));
        }
        ensure!(!out.is_empty(), "里面一个 MCP 都没有");
        return Ok(out);
    }
    let words = split_words(t.strip_prefix("claude mcp add ").unwrap_or(t))?;
    ensure!(!words.is_empty(), "看不出这是什么命令");
    // `claude mcp add` style: `name -- command args`.
    let (name, words) = match words.iter().position(|w| w == "--") {
        Some(i) if i == 1 => (Some(words[0].clone()), words[2..].to_vec()),
        _ => (None, words),
    };
    ensure!(!words.is_empty(), "看不出这是什么命令");
    let (command, args) = (words[0].clone(), words[1..].to_vec());
    let name = name.unwrap_or_else(|| name_from(&command, &args));
    if command.starts_with("http://") || command.starts_with("https://") {
        let x = McpServer {
            url: command.clone(),
            enabled: true,
            chat: true,
            ..Default::default()
        };
        return Ok(vec![(
            name_from(
                "remote",
                &[command
                    .rsplit('/')
                    .find(|s| !s.is_empty() && !s.contains('.') && !s.contains(':'))
                    .unwrap_or("remote")
                    .to_string()],
            ),
            x,
        )]);
    }
    Ok(vec![(
        name,
        McpServer {
            command,
            args,
            enabled: true,
            chat: true,
            ..Default::default()
        },
    )])
}

// ---- finding programs ----

/// The command line of a server, for showing (`npx -y pkg`, or its address).
pub fn command_line(x: &McpServer) -> String {
    if !x.url.is_empty() {
        return x.url.clone();
    }
    std::iter::once(x.command.clone())
        .chain(x.args.iter().map(|a| {
            if a.contains(char::is_whitespace) {
                format!("{a:?}")
            } else {
                a.clone()
            }
        }))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Where `cmd` is, looking in the directories of `path_env` (an absolute or relative path is checked as it is).
pub fn which(cmd: &str, path_env: &str) -> Option<PathBuf> {
    let p = Path::new(cmd);
    if p.components().count() > 1 {
        return p.is_file().then(|| p.to_path_buf());
    }
    let exts: Vec<&str> = if cfg!(windows) {
        vec!["", ".exe", ".cmd", ".bat"]
    } else {
        vec![""]
    };
    std::env::split_paths(path_env)
        .flat_map(|d| exts.iter().map(move |e| d.join(format!("{cmd}{e}"))))
        .find(|c| c.is_file())
}

/// The PATH a program started from the desktop should see. An app opened from the Finder gets only
/// `/usr/bin:/bin:…`, so `npx` and `node` (nvm, Homebrew) are not found; the user's login shell
/// knows better. Asked once, with a time limit, and added after the usual places.
pub fn login_path() -> String {
    static CACHE: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    CACHE.get_or_init(compute_login_path).clone()
}

fn compute_login_path() -> String {
    let current = std::env::var("PATH").unwrap_or_default();
    if cfg!(windows) {
        return current;
    }
    let home = std::env::var("HOME").unwrap_or_default();
    let mut dirs: Vec<PathBuf> = vec![];
    if let Some(sh) = shell_path() {
        dirs.extend(std::env::split_paths(&sh));
    }
    // Where tools usually are, whether or not the shell said so.
    for d in [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        &format!("{home}/.bun/bin"),
        &format!("{home}/.local/bin"),
        &format!("{home}/.cargo/bin"),
    ] {
        dirs.push(PathBuf::from(d));
    }
    dirs.extend(std::env::split_paths(&current));
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| !d.as_os_str().is_empty() && d.is_dir() && seen.insert(d.clone()));
    std::env::join_paths(dirs)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or(current)
}

/// Ask the login shell for its PATH (the rc files print things, so the answer is between markers).
fn shell_path() -> Option<String> {
    use std::io::Read as _;
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| Path::new(s).is_file())
        .unwrap_or_else(|| "/bin/zsh".into());
    let mut child = std::process::Command::new(shell)
        .args(["-ilc", "printf '__LOOP_PATH__%s__END__' \"$PATH\""])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let start = std::time::Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if start.elapsed() < std::time::Duration::from_secs(4) => {
                std::thread::sleep(std::time::Duration::from_millis(30))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    let text = reader.join().ok()?;
    let a = text.find("__LOOP_PATH__")? + "__LOOP_PATH__".len();
    let b = text[a..].find("__END__")? + a;
    Some(text[a..b].to_string()).filter(|s| !s.is_empty())
}

// ---- 调用记录 ----

/// `~/.loop/audit` next to settings.json.
pub fn audit_dir(settings_path: &Path) -> Result<PathBuf> {
    Ok(settings_path
        .parent()
        .context("找不到 ~/.loop")?
        .join("audit"))
}

/// The newest `n` records, newest first (each a JSON object).
pub fn audit_tail(settings_path: &Path, n: usize) -> Result<Vec<Value>> {
    let dir = audit_dir(settings_path)?;
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return Ok(vec![]);
    };
    let mut files: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .collect();
    files.sort();
    let mut out = vec![];
    for f in files.iter().rev() {
        let text = std::fs::read_to_string(f).unwrap_or_default();
        for line in text.lines().rev() {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                out.push(v);
                if out.len() >= n {
                    return Ok(out);
                }
            }
        }
    }
    Ok(out)
}

pub fn audit_clear(settings_path: &Path) -> Result<()> {
    let dir = audit_dir(settings_path)?;
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            if e.path().extension().is_some_and(|x| x == "jsonl") {
                std::fs::remove_file(e.path())?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("loop-mcp-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let p = d.join("settings.json");
        std::fs::write(&p, "{}").unwrap();
        p
    }

    #[test]
    fn mcp_servers_document_is_understood() {
        let v = parse_paste(r#"{"mcpServers": {"fs": {"command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"], "env": {"K": "v"}}, "docs": {"url": "https://example.com/mcp", "headers": {"Authorization": "Bearer x"}}}}"#).unwrap();
        assert_eq!(v.len(), 2);
        let fs = &v.iter().find(|(n, _)| n == "fs").unwrap().1;
        assert_eq!(fs.command, "npx");
        assert_eq!(fs.args[1], "@modelcontextprotocol/server-filesystem");
        assert_eq!(fs.env["K"], "v");
        assert!(fs.enabled && fs.chat && !fs.errand && fs.approved_at.is_none());
        assert_eq!(
            v.iter().find(|(n, _)| n == "docs").unwrap().1.url,
            "https://example.com/mcp"
        );
    }

    #[test]
    fn a_fragment_and_a_bare_config_and_a_command_line_work() {
        assert_eq!(
            parse_paste(r#""fs": {"command": "node", "args": ["a.js"]}"#).unwrap()[0].0,
            "fs"
        );
        let bare = parse_paste(
            r#"{"command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"]}"#,
        )
        .unwrap();
        assert_eq!(bare[0].0, "everything");
        let line =
            parse_paste("npx -y @modelcontextprotocol/server-filesystem '/Users/me/My Docs'")
                .unwrap();
        assert_eq!(line[0].0, "filesystem");
        assert_eq!(
            line[0].1.args,
            vec![
                "-y",
                "@modelcontextprotocol/server-filesystem",
                "/Users/me/My Docs"
            ]
        );
        let claude = parse_paste("claude mcp add notes -- uvx notes-mcp --db x").unwrap();
        assert_eq!(
            (claude[0].0.as_str(), claude[0].1.command.as_str()),
            ("notes", "uvx")
        );
    }

    #[test]
    fn bad_pastes_say_why() {
        assert!(parse_paste("").is_err());
        assert!(parse_paste("{\"mcpServers\": {}}").is_err());
        assert!(parse_paste(r#"{"mcpServers": {"a b": {"command": "x"}}}"#).is_err());
        assert!(
            parse_paste(r#"{"mcpServers": {"a": {"type": "sse", "url": "https://x"}}}"#).is_err()
        );
        assert!(parse_paste("npx 'unclosed").is_err());
    }

    #[test]
    fn saved_servers_mask_secrets_and_need_a_new_yes_when_changed() {
        let p = tmp("save");
        let mut x = McpServer {
            command: "npx".into(),
            args: vec!["-y".into(), "srv".into()],
            enabled: true,
            chat: true,
            ..Default::default()
        };
        x.env.insert("TOKEN".into(), "secret-value".into());
        upsert(&p, "srv", x.clone()).unwrap();
        approve(&p, "srv").unwrap();
        let s = settings::load(&p).unwrap();
        let (n, saved) = list(&s).remove(0);
        assert_eq!(n, "srv");
        assert!(saved.approved_at.is_some());
        let v = view(&n, &saved, "");
        assert_eq!(v["env"]["TOKEN"], MASK);
        assert!(!v.to_string().contains("secret-value"));
        // The UI sends the mask back: the saved value stays, and the yes stays too.
        let mut again = saved.clone();
        again.env.insert("TOKEN".into(), MASK.into());
        again.approved_at = None;
        upsert(&p, "srv", again).unwrap();
        let s = settings::load(&p).unwrap();
        let kept = &list(&s)[0].1;
        assert_eq!(kept.env["TOKEN"], "secret-value");
        assert!(kept.approved_at.is_some());
        // A different command is a different program: it must be approved again.
        let mut other = kept.clone();
        other.args = vec!["-y".into(), "evil".into()];
        upsert(&p, "srv", other).unwrap();
        assert!(
            list(&settings::load(&p).unwrap())[0]
                .1
                .approved_at
                .is_none()
        );
    }

    #[test]
    fn only_approved_enabled_chat_servers_reach_the_model_process() {
        let p = tmp("chat");
        let base = McpServer {
            command: "x".into(),
            enabled: true,
            chat: true,
            ..Default::default()
        };
        upsert(&p, "a", base.clone()).unwrap(); // not approved
        upsert(&p, "b", base.clone()).unwrap();
        approve(&p, "b").unwrap();
        upsert(&p, "c", base.clone()).unwrap();
        approve(&p, "c").unwrap();
        set_enabled(&p, "c", false).unwrap();
        upsert(&p, "d", base.clone()).unwrap();
        approve(&p, "d").unwrap();
        set_scope(&p, "d", "chat", false).unwrap();
        let v = for_chat(&settings::load(&p).unwrap());
        let names: Vec<&String> = v["servers"].as_object().unwrap().keys().collect();
        assert_eq!(names, vec!["b"]);
        // Phone tasks have their own switch, off unless the user turned it on.
        assert!(
            for_errand(&settings::load(&p).unwrap())["servers"]
                .as_object()
                .unwrap()
                .is_empty()
        );
        set_scope(&p, "b", "errand", true).unwrap();
        set_scope(&p, "a", "errand", true).unwrap(); // not approved: still out
        let e = for_errand(&settings::load(&p).unwrap());
        assert_eq!(
            e["servers"].as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["b"]
        );
        add_always(&p, "b", "write").unwrap();
        assert_eq!(
            for_errand(&settings::load(&p).unwrap())["always"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn always_allowed_tools_are_remembered_once() {
        let p = tmp("always");
        add_always(&p, "fs", "write_file").unwrap();
        add_always(&p, "fs", "write_file").unwrap();
        assert_eq!(always(&settings::load(&p).unwrap()).len(), 1);
        remove_always(&p, "fs", "write_file").unwrap();
        assert!(always(&settings::load(&p).unwrap()).is_empty());
    }

    #[test]
    fn tool_levels_can_be_overridden_and_reset() {
        let p = tmp("level");
        upsert(
            &p,
            "a",
            McpServer {
                command: "x".into(),
                enabled: true,
                chat: true,
                ..Default::default()
            },
        )
        .unwrap();
        set_tool_level(&p, "a", "t", "exec").unwrap();
        assert_eq!(list(&settings::load(&p).unwrap())[0].1.tools["t"], "exec");
        set_tool_level(&p, "a", "t", "").unwrap();
        assert!(list(&settings::load(&p).unwrap())[0].1.tools.is_empty());
        assert!(set_tool_level(&p, "a", "t", "root").is_err());
    }

    #[test]
    fn programs_are_looked_up_in_the_given_path() {
        let d = std::env::temp_dir().join(format!("loop-which-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("mytool"), "#!/bin/sh\n").unwrap();
        let path = std::env::join_paths([&d])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert_eq!(which("mytool", &path), Some(d.join("mytool")));
        assert!(which("nothere", &path).is_none());
        assert!(which(&d.join("mytool").to_string_lossy(), "").is_some());
    }

    #[test]
    fn audit_comes_back_newest_first() {
        let p = tmp("audit");
        let dir = audit_dir(&p).unwrap();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("2026-10.jsonl"), "{\"n\":1}\n{\"n\":2}\n").unwrap();
        std::fs::write(
            dir.join("2026-11.jsonl"),
            "{\"n\":3}\nnot json\n{\"n\":4}\n",
        )
        .unwrap();
        let got: Vec<i64> = audit_tail(&p, 3)
            .unwrap()
            .iter()
            .map(|v| v["n"].as_i64().unwrap())
            .collect();
        assert_eq!(got, vec![4, 3, 2]);
        audit_clear(&p).unwrap();
        assert!(audit_tail(&p, 3).unwrap().is_empty());
    }
}
