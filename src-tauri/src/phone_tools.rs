//! The 对话 model's hands on a phone: look at the screen, open an app, hand a whole task to Loop
//! (`phone_task`) and stop it. They run here because only here are the phones (the model process
//! never touches one).
//!
//! `phone_task` does not start the task. It writes it down (`Pending`) and the turn goes on; when
//! the reply is stored, `loop_cmds::chat_impl` shows the task card on it and only then drives the
//! task. Otherwise a question or the result of a quick task could land in the thread before the
//! reply that announces it.

use crate::bus::EventBus;
use crate::engine::AgentSlot;
use anyhow::{Result, anyhow, bail};
use loop_core::Store;
use loop_core::errand;
use loop_core::orchestrator::Orchestrator;
use loop_core::view::PhoneView;
use loop_device::device::{Action, ObserveMode};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// Tasks the 对话 registered in a turn and that have not started: thread → errand ids.
pub type Pending = Arc<Mutex<HashMap<String, Vec<String>>>>;

#[derive(Clone)]
pub struct PhoneHost {
    pub store: Arc<Store>,
    pub orch: Arc<Orchestrator<AgentSlot>>,
    pub bus: EventBus,
    pub skills: PathBuf,
    pub pending: Pending,
}

/// The tool names this module answers.
pub const TOOLS: &[&str] = &["phone_screen", "phone_launch", "phone_task", "phone_task_stop", "phone_adb"];

/// The screen, as much as the model gets to read.
const SCREEN_MAX: usize = 6000;

fn arg<'a>(args: &'a Value, k: &str) -> Option<&'a str> {
    args.get(k).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty())
}

/// The phone the model meant: named, or the only one there is.
fn pick_phone(store: &Store, args: &Value) -> Result<PhoneView> {
    if let Some(p) = arg(args, "phone") {
        return loop_core::assistant::resolve_phone(store, p);
    }
    let all = loop_core::view::phones(store)?;
    match all.len() {
        0 => bail!("还没有手机"),
        1 => Ok(all[0].clone()),
        _ => bail!("在哪部手机上？（现有：{}）", all.iter().map(|p| p.name.as_str()).collect::<Vec<_>>().join("、")),
    }
}

/// Can something be done on this phone now? One task at a time; never while the user holds it.
pub fn check_phone_in(store: &Store, orch: &Orchestrator<AgentSlot>, phone: &str) -> Result<()> {
    if !loop_core::view::phones(store)?.iter().any(|p| p.id == phone) {
        bail!("没有这部手机");
    }
    if orch.is_reserved(phone) {
        bail!("这部手机正在做另一件交代的事，等它做完再开始");
    }
    if orch.takeover(phone).is_held() {
        bail!("你正在接管这部手机：先交还给 Loop 再开始");
    }
    Ok(())
}

pub async fn call(h: &PhoneHost, name: &str, args: &Value) -> Result<Value> {
    match name {
        "phone_screen" => screen(h, args).await,
        "phone_launch" => launch(h, args).await,
        "phone_task" => task(h, args),
        "phone_task_stop" => stop(h, args),
        "phone_adb" => adb(h, args).await,
        _ => bail!("没有这个工具：{name}"),
    }
}

/// What is on the phone now. A screen only the user may handle (login, payment, a code) is not
/// shown: its content is not for the model.
async fn screen(h: &PhoneHost, args: &Value) -> Result<Value> {
    let p = pick_phone(&h.store, args)?;
    if h.orch.takeover(&p.id).is_held() {
        bail!("你正在接管「{}」：交还给 Loop 之后才能看屏幕", p.name);
    }
    let phone = h.orch.phone_handle(&p.id)?;
    let obs = phone.observe(ObserveMode::Tree).await;
    let Some(tree) = obs.tree else {
        bail!("读不到「{}」的界面：{}", p.name, obs.tree_error.as_deref().unwrap_or("没有返回"));
    };
    if let Some(hit) = loop_core::policy::detect_human_only(&tree, &[]) {
        return Ok(json!({ "phone": p.name, "humanOnly": hit.word, "note": format!("手机上是「{}」，只有用户本人能处理，内容不给你看。告诉用户去处理。", hit.word) }));
    }
    let mut lines = tree.to_lines();
    if lines.chars().count() > SCREEN_MAX {
        lines = format!("{}\n…（后面的省略了）", lines.chars().take(SCREEN_MAX).collect::<String>());
    }
    let busy = h.orch.is_reserved(&p.id);
    Ok(json!({
        "phone": p.name,
        "foreground": obs.foreground,
        "package": tree.package(),
        "screen": lines,
        "note": busy.then_some("这部手机正在做一件事，屏幕在变；只是看一眼，别在上面再动手。"),
    }))
}

async fn launch(h: &PhoneHost, args: &Value) -> Result<Value> {
    let p = pick_phone(&h.store, args)?;
    let package = arg(args, "package").ok_or_else(|| anyhow!("package 不能为空：要打开的 App 的包名（get_phone 里能看到装了哪些）"))?;
    check_phone_in(&h.store, &h.orch, &p.id)?;
    let phone = h.orch.phone_handle(&p.id)?;
    // Already what the phone shows: no second start (it would put the app back on its first page).
    if phone.observe(ObserveMode::Tree).await.is_in_foreground(package) {
        return Ok(json!({ "ok": true, "alreadyOpen": true, "phone": p.name, "package": package, "note": "这个 App 已经在前台，没有重新打开，直接用。要看现在的屏幕用 phone_screen。" }));
    }
    phone.act(&Action::Launch { package: package.to_string() }).await.map_err(|x| anyhow!("打不开 {package}：{x:#}"))?;
    Ok(json!({ "ok": true, "phone": p.name, "package": package, "note": "已经打开。要看现在的屏幕用 phone_screen。" }))
}

/// Write a task down; it starts when the turn's reply is stored.
fn task(h: &PhoneHost, args: &Value) -> Result<Value> {
    let thread = arg(args, "_thread").ok_or_else(|| anyhow!("这条消息不在任何话题里，不能开始手机任务"))?;
    let goal = arg(args, "goal").ok_or_else(|| anyhow!("goal 不能为空：整件事，带上用户给的关键词、数量、原文"))?;
    let p = pick_phone(&h.store, args)?;
    check_phone_in(&h.store, &h.orch, &p.id)?;
    if errand::failed_since_user_spoke(&h.store, thread, goal)? {
        bail!("这件事刚失败过，再做一次也是同样的结果。换个办法，或者把失败的原因告诉用户。");
    }
    let mut pending = h.pending.lock().unwrap();
    let mine = pending.entry(thread.to_string()).or_default();
    if mine.iter().any(|id| errand::get(&h.store, id).is_ok_and(|e| e.phone_id == p.id)) {
        bail!("这一轮已经为「{}」登记了一件事：一部手机一次只做一件，等它做完再安排下一件", p.name);
    }
    let allow: Vec<String> = args.get("allow").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    let now = loop_core::runlog::now_ms();
    let prefs: Vec<String> = loop_core::memory::list(&h.store, loop_core::memory::Scope::User, &["active"])
        .unwrap_or_default()
        .into_iter()
        .filter(|m| m.valid_until.is_none_or(|t| t > now))
        .map(|m| m.text)
        .collect();
    let skills: Vec<(String, String, String)> = loop_core::chat::ai_skills(&h.skills, false).into_iter().map(|k| (k.id, k.name, k.description)).collect();
    let brief = errand::compose_brief(arg(args, "brief").unwrap_or(""), &prefs, &skills);
    let id = errand::create_from_chat(&h.store, thread, &p.id, goal, arg(args, "app"), &allow, &brief)?;
    mine.push(id.clone());
    Ok(json!({
        "ok": true,
        "errandId": id,
        "phone": p.name,
        "note": "已经登记，你的回复发出后 Loop 就在手机上开始做，跑完会回到这个话题。回复里说「我去做了，做完告诉你」，不要编结果，也不用等。",
    }))
}

/// Stop a task of this thread (the card also has 停止).
fn stop(h: &PhoneHost, args: &Value) -> Result<Value> {
    let thread = arg(args, "_thread").ok_or_else(|| anyhow!("这条消息不在任何话题里"))?;
    let id = arg(args, "id").ok_or_else(|| anyhow!("id 不能为空：phone_task 返回的 errandId"))?;
    let e = errand::get(&h.store, id)?;
    anyhow::ensure!(e.thread_id == thread, "这件事不在这个话题里");
    if !errand::stop(&h.store, id)? {
        if let Ok(x) = errand::get(&h.store, id) {
            h.bus.emit("errand", &x);
        }
    }
    Ok(json!({ "ok": true, "note": "已经让它停下。" }))
}

/// What `adb_shell` may print back to the model.
const ADB_OUT_MAX: usize = 12_000;

/// Words that turn a `dumpsys <service>` into a change (`dumpsys battery set …`, `deviceidle force-idle`).
const DUMPSYS_CHANGES: &[&str] = &["set", "reset", "unplug", "enable", "disable", "force-idle", "unforce", "step", "whitelist", "clear", "kill", "stop", "start", "add", "remove"];

/// The commands `adb_shell` runs: only ones that read. This is the check that makes the tool read-level, so
/// it lets through what is listed and refuses everything else (no `;` `&` `|` `<` `>` `$` `` ` ``, no `\`, no brackets, no new lines).
pub fn adb_read_only(cmd: &str) -> Result<()> {
    let cmd = cmd.trim();
    if cmd.is_empty() {
        bail!("command 不能为空");
    }
    if let Some(c) = cmd.chars().find(|c| ";&|<>$`\\()\n\r".contains(*c)) {
        bail!("命令里不能有「{}」：一次只执行一条简单的只读命令，不能拼接、重定向或嵌套", c.escape_default());
    }
    let t: Vec<&str> = cmd.split_whitespace().collect();
    let ok = match t[0] {
        "getprop" => t.len() <= 2,
        "settings" => matches!(t.get(1), Some(&"get") | Some(&"list")) && (3..=4).contains(&t.len()),
        "wm" => matches!(t.as_slice(), ["wm", "size"] | ["wm", "density"]),
        "pm" => t.get(1) == Some(&"list"),
        "cmd" => t.get(1) == Some(&"package") && t.get(2) == Some(&"query-activities"),
        "dumpsys" => t.len() >= 2 && !t[1..].iter().any(|a| DUMPSYS_CHANGES.contains(a)),
        _ => false,
    };
    if !ok {
        bail!("adb_shell 只能执行这些只读命令：dumpsys <服务>、pm list …、settings get <表> <键>、getprop [键]、wm size、wm density、cmd package query-activities …。「{cmd}」不在里面");
    }
    Ok(())
}

/// A read-only question to a phone (`adb shell <command>`).
async fn adb(h: &PhoneHost, args: &Value) -> Result<Value> {
    let command = arg(args, "command").ok_or_else(|| anyhow!("command 不能为空：例如 dumpsys battery"))?;
    adb_read_only(command)?;
    let p = pick_phone(&h.store, args)?;
    let phone = h.orch.phone_handle(&p.id)?;
    let out = loop_device::adb::run_serial(phone.serial(), &["shell", command]).await.map_err(|e| anyhow!("在「{}」上执行失败：{e:#}", p.name))?;
    let total = out.chars().count();
    let text: String = out.chars().take(ADB_OUT_MAX).collect();
    Ok(json!({ "phone": p.name, "output": text, "truncated": (total > ADB_OUT_MAX).then_some(format!("输出有 {total} 个字，只给了前 {ADB_OUT_MAX} 个：换个更具体的命令")) }))
}

#[cfg(test)]
mod adb_tests {
    use super::adb_read_only;

    #[test]
    fn reads_pass() {
        for c in ["dumpsys battery", "dumpsys window displays", "pm list packages -3", "settings get secure android_id", "getprop", "getprop ro.build.version.release", "wm size", "wm density", "cmd package query-activities --brief -a android.intent.action.VIEW"] {
            assert!(adb_read_only(c).is_ok(), "{c}");
        }
    }

    #[test]
    fn changes_and_chaining_are_refused() {
        for c in [
            "", "rm -rf /sdcard", "pm uninstall com.x", "pm list packages; rm -rf /sdcard", "getprop && reboot", "dumpsys battery | cat", "dumpsys battery set level 5", "dumpsys deviceidle force-idle",
            "settings put global x 1", "wm size 100x100", "wm size reset", "getprop $(reboot)", "getprop `reboot`", "dumpsys battery > /sdcard/x", "cmd package install x", "input tap 1 1", "dumpsys",
            "getprop\nreboot", "cmd activity start x",
        ] {
            assert!(adb_read_only(c).is_err(), "should refuse: {c:?}");
        }
    }
}
