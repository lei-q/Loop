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
use loop_device::device::{Action, Device, ObserveMode};
use loop_device::scrcpy::SessionManager;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Tasks the 对话 registered in a turn and that have not started: thread → errand ids.
pub type Pending = Arc<Mutex<HashMap<String, Vec<String>>>>;

/// What the user attached to a thread's latest message that had files, by the name the model sees: thread → (file name, path).
/// Only here are the paths of the user's computer: the model names a file and never holds one.
pub type ThreadFiles = Arc<Mutex<HashMap<String, Vec<(String, PathBuf)>>>>;

#[derive(Clone)]
pub struct PhoneHost {
    pub store: Arc<Store>,
    pub orch: Arc<Orchestrator<AgentSlot>>,
    pub bus: EventBus,
    pub skills: PathBuf,
    pub pending: Pending,
    pub files: ThreadFiles,
    pub mirrors: Arc<SessionManager>,
}

/// The tool names this module answers.
pub const TOOLS: &[&str] = &["phone_screen", "phone_launch", "phone_task", "phone_task_stop", "phone_adb", "phone_push_media", "publish_post"];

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
        "phone_push_media" => push_media(h, args).await,
        "publish_post" => publish_post(h, args).await,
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
    // The 流程 too (saved, shown on the phone, the ones that come with Loop): a task may follow their steps as well.
    let flows: Vec<(String, String, String)> = loop_core::spaces::skills(&h.store, &h.skills, "ops").unwrap_or_default().into_iter().map(|k| (k.id, k.title, k.about)).collect();
    let (prefs, left_out) = errand::prefs_for(goal, &prefs);
    let mut brief = errand::compose_brief(arg(args, "brief").unwrap_or(""), &prefs, left_out, &skills, &flows);
    // A task for a step of the topic's 工作单: which step, and what the steps before it came to. Checked before the task exists.
    let step = args.get("step").and_then(Value::as_i64);
    if let Some(seq) = step {
        let extra = loop_core::plan::brief_for(&h.store, thread, seq)?;
        if extra.is_empty() {
            bail!("工作单里没有第 {seq} 步：先用 plan_set 写一份，或者不填 step");
        }
        brief = format!("{extra}\n{brief}");
    }
    let id = errand::create_from_chat(&h.store, thread, &p.id, goal, arg(args, "app"), &allow, &brief)?;
    if let Some(seq) = step {
        loop_core::plan::attach_errand(&h.store, thread, seq, &id)?;
    }
    mine.push(id.clone());
    Ok(json!({
        "ok": true,
        "errandId": id,
        "phone": p.name,
        "note": "已经登记，你的回复发出后 Loop 就在手机上开始做，跑完会回到这个话题。回复里说「我去做了，做完告诉你」，不要编结果，也不用等。",
    }))
}

/// Where the media a task works from is put on the phone (not the publish folder: pushing replaces what a folder holds).
pub const CHAT_MEDIA_DIR: &str = "/sdcard/Pictures/LoopChat";

/// Remember what a thread's message attached. A message with files replaces the thread's earlier set: "the pictures"
/// is what the user attached last.
pub fn remember_files(files: &ThreadFiles, thread: &str, paths: &[String]) {
    let now: Vec<(String, PathBuf)> = paths
        .iter()
        .filter_map(|p| {
            let path = PathBuf::from(p);
            let name = path.file_name()?.to_string_lossy().into_owned();
            Some((name, path))
        })
        .collect();
    if !now.is_empty() {
        files.lock().unwrap().insert(thread.to_string(), now);
    }
}

fn is_media(path: &Path) -> bool {
    let ext = path.extension().map(|x| x.to_string_lossy().to_lowercase()).unwrap_or_default();
    ["png", "jpg", "jpeg", "webp", "gif", "mp4", "mov", "m4v", "webm", "3gp"].contains(&ext.as_str())
}

/// The pictures and videos the model meant, from what was attached: by name, or (no names) all of them.
pub fn pick_media(attached: &[(String, PathBuf)], names: &[String]) -> Result<Vec<PathBuf>> {
    let media: Vec<&(String, PathBuf)> = attached.iter().filter(|(_, p)| is_media(p)).collect();
    if media.is_empty() {
        bail!("这个话题里用户没有附过图片或视频：让他把素材拖进对话再试");
    }
    if names.is_empty() {
        return Ok(media.iter().map(|(_, p)| p.clone()).collect());
    }
    names
        .iter()
        .map(|n| {
            media.iter().find(|(name, _)| name == n).map(|(_, p)| p.clone()).ok_or_else(|| anyhow!("没有叫「{n}」的图片或视频（附过的有：{}）", media.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join("、")))
        })
        .collect()
}

fn files_of(h: &PhoneHost, args: &Value) -> Result<Vec<PathBuf>> {
    let thread = arg(args, "_thread").ok_or_else(|| anyhow!("这条消息不在任何话题里"))?;
    let names: Vec<String> = args.get("files").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
    let attached = h.files.lock().unwrap().get(thread).cloned().unwrap_or_default();
    pick_media(&attached, &names)
}

/// Put the attached pictures or videos on a phone (its gallery), for a task there to work from.
async fn push_media(h: &PhoneHost, args: &Value) -> Result<Value> {
    let p = pick_phone(&h.store, args)?;
    let files = files_of(h, args)?;
    let paths = Device::new(p.serial.clone(), h.mirrors.clone()).push_media(CHAT_MEDIA_DIR, &files).await.map_err(|x| anyhow!("推不到「{}」：{x:#}", p.name))?;
    Ok(json!({
        "ok": true, "phone": p.name, "count": paths.len(),
        "note": format!("已经推到手机相册的「LoopChat」文件夹（按顺序，{} 个）。接着用 phone_task，goal 里说「从相册的 LoopChat 文件夹里选刚放进去的」那几张图或那个视频。每推一次，这个文件夹里原来的就换掉了。", paths.len()),
    }))
}

/// Write a post for an account: a draft for the user's yes, or (`confirm_now`, which the model process gives only when the
/// user's words asked to publish) scheduled at once with the media on the phone.
async fn publish_post(h: &PhoneHost, args: &Value) -> Result<Value> {
    let account = loop_core::assistant::resolve_account(&h.store, arg(args, "account").unwrap_or(""))?;
    let title = arg(args, "title").ok_or_else(|| anyhow!("title 不能为空：笔记标题，最多 20 个字"))?;
    let body = arg(args, "body").ok_or_else(|| anyhow!("body 不能为空：笔记正文，最多 1000 个字"))?;
    let files = files_of(h, args)?;
    let media: Vec<String> = files.iter().map(|f| f.to_string_lossy().into_owned()).collect();
    let confirm_now = args.get("confirm_now").and_then(Value::as_bool).unwrap_or(false);
    let post = loop_core::publish::post_from_chat(&h.store, &account.id, &media, arg(args, "brief").unwrap_or(title), title, body)?;
    if !confirm_now {
        return Ok(json!({
            "ok": true, "account": account.handle, "contentId": post.content_id, "draftId": post.draft_id, "published": false,
            "note": "已经存成草稿，放在「今天」里等用户确认，他点了确认才会发。回复里把标题和正文写给他看，说清楚要他确认；不要说已经发布。",
        }));
    }
    // The user's words said publish: the media goes onto the phone first (the run reads it from there). If that fails the draft
    // stays, waiting for the user's yes like any other (confirming it pushes the media again).
    let serial = h.store.phone_serial_of(&account.id)?;
    let paths = Device::new(serial, h.mirrors.clone())
        .push_media(loop_core::publish::DEVICE_DIR, &files)
        .await
        .map_err(|x| anyhow!("素材推不到手机，笔记没有排上（草稿还在「今天」里，等用户确认）：{x:#}"))?;
    let sch = loop_core::publish::confirm(&h.store, &post.draft_id, None, None, None)?;
    loop_core::publish::set_device_media(&h.store, &post.content_id, &paths)?;
    Ok(json!({
        "ok": true, "account": account.handle, "contentId": post.content_id, "published": false, "scheduled": true, "plannedAt": sch.planned_at,
        "note": "已经排上，Loop 会在手机上发出去（同一部手机上的发布至少错开 20 分钟，时间会顺延）。发出后在「今天」里能看到结果。回复里说「已经排上了」，不要说已经发出去。",
    }))
}

#[cfg(test)]
mod media_tests {
    use super::*;

    fn attached() -> Vec<(String, PathBuf)> {
        ["a.png", "clip.mp4", "notes.md"].iter().map(|n| (n.to_string(), PathBuf::from(format!("/Users/me/{n}")))).collect()
    }

    #[test]
    fn no_names_means_every_picture_and_video_but_not_text() {
        let got = pick_media(&attached(), &[]).unwrap();
        assert_eq!(got, vec![PathBuf::from("/Users/me/a.png"), PathBuf::from("/Users/me/clip.mp4")]);
    }

    #[test]
    fn a_name_is_looked_up_and_a_wrong_one_says_what_there_is() {
        assert_eq!(pick_media(&attached(), &["clip.mp4".into()]).unwrap(), vec![PathBuf::from("/Users/me/clip.mp4")]);
        let e = pick_media(&attached(), &["nope.png".into()]).unwrap_err().to_string();
        assert!(e.contains("nope.png") && e.contains("a.png、clip.mp4") && !e.contains("notes.md"), "{e}");
        // A text file is not media, even when asked for by name.
        assert!(pick_media(&attached(), &["notes.md".into()]).is_err());
        assert!(pick_media(&[], &[]).unwrap_err().to_string().contains("没有附过"));
    }

    #[test]
    fn a_message_with_files_replaces_the_set_and_one_without_keeps_it() {
        let files: ThreadFiles = Arc::default();
        remember_files(&files, "t1", &["/x/a.png".into(), "/x/b.png".into()]);
        remember_files(&files, "t1", &[]);
        assert_eq!(files.lock().unwrap()["t1"].len(), 2, "no new files: what was attached stays");
        remember_files(&files, "t1", &["/x/c.mp4".into()]);
        assert_eq!(files.lock().unwrap()["t1"], vec![("c.mp4".to_string(), PathBuf::from("/x/c.mp4"))]);
        assert!(files.lock().unwrap().get("t2").is_none());
    }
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
