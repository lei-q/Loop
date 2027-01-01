//! 对话 can observe a phone or register a whole task (even just opening an app). It cannot
//! drive the UI step by step. Media import and publishing are separate host operations.
//!
//! `phone_task` does not start the task. It writes it down (`Pending`) and the turn goes on; when
//! the reply is stored, `loop_cmds::chat_impl` shows the task card on it and only then drives the
//! task. Otherwise a question or the result of a quick task could land in the thread before the
//! reply that announces it.

use crate::bus::EventBus;
pub(crate) mod instant;
use crate::engine::AgentSlot;
use anyhow::{Result, anyhow, bail};
use loop_core::Store;
use loop_core::orchestrator::Orchestrator;
use loop_core::phone_task;
use loop_core::view::PhoneView;
use loop_device::device::{Device, ObserveMode};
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
pub const TOOLS: &[&str] = &[
    "phone_screen",
    "run_sma",
    "sma_search",
    "sma_describe",
    "phone_task",
    "phone_task_result",
    "phone_task_stop",
    "phone_adb",
    "phone_push_media",
    "publish_post",
    "prepare_task",
    "forget_playbook",
];

/// The screen, as much as the model gets to read.
const SCREEN_MAX: usize = 6000;

fn arg<'a>(args: &'a Value, k: &str) -> Option<&'a str> {
    args.get(k)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

fn execution_depth(args: &Value) -> Result<Option<&'static str>> {
    match args.get("executionDepth").and_then(Value::as_str) {
        None => Ok(None),
        Some("standard") => Ok(Some("standard")),
        Some("deep") => Ok(Some("deep")),
        Some(_) => bail!("executionDepth 只能是 standard 或 deep"),
    }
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
        _ => bail!(
            "在哪部手机上？（现有：{}）",
            all.iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>()
                .join("、")
        ),
    }
}

/// What the model is told when the user holds the phone: it cannot look at or move it, and must not answer as if it had.
const TAKEN_OVER: &str = "用户正在接管这部手机，Loop 现在动不了它，也看不到它的屏幕。不要用没读到的手机内容回答、不要编；直接告诉用户：你在接管，交还给 Loop 之后我再去看 / 去做（对话输入框上方有「交还给 Loop」按钮，点了我就接着做刚才的事）。";

/// Can something be done on this phone now? One task at a time; never while the user holds it.
pub fn check_phone_in(store: &Store, orch: &Orchestrator<AgentSlot>, phone: &str) -> Result<()> {
    if !loop_core::view::phones(store)?
        .iter()
        .any(|p| p.id == phone)
    {
        bail!("没有这部手机");
    }
    loop_core::device_events::allowed(store, phone)?;
    if orch.is_reserved(phone) && !orch.interrupt_idle(phone) {
        bail!("这部手机正在做另一件交代的事，等它做完再开始");
    }
    if orch.takeover(phone).is_held() {
        bail!("{TAKEN_OVER}");
    }
    Ok(())
}

pub async fn call(h: &PhoneHost, name: &str, args: &Value) -> Result<Value> {
    match name {
        "phone_screen" => screen(h, args).await,
        "sma_search" | "sma_describe" => {
            let _plugin = crate::sma_setup::lease().await;
            anyhow::ensure!(crate::sma_setup::for_chat(), "SMA 插件未启用对话权限");
            crate::sma::routes::discover(name, args).await
        }
        "run_sma" => {
            crate::sma::routes::dispatch(h, name, args)?.ok_or_else(|| anyhow!("未登记 SMA 任务"))
        }
        "phone_task" => task(h, args),
        "phone_task_result" => result_page(&h.store, args),
        "prepare_task" => prepare(h, args).await,
        "forget_playbook" => forget(h, args),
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
        bail!("你正在接管「{}」。{TAKEN_OVER}", p.name);
    }
    let phone = h.orch.phone_handle(&p.id)?;
    let obs = phone.observe(ObserveMode::Tree).await;
    let Some(tree) = obs.tree else {
        bail!(
            "读不到「{}」的界面：{}",
            p.name,
            obs.tree_error.as_deref().unwrap_or("没有返回")
        );
    };
    if let Some(hit) = loop_core::policy::detect_human_only(&tree, &[]) {
        return Ok(
            json!({ "phone": p.name, "humanOnly": hit.word, "note": format!("手机上是「{}」，只有用户本人能处理，内容不给你看。告诉用户去处理。", hit.word) }),
        );
    }
    let mut lines = tree.to_lines();
    if lines.chars().count() > SCREEN_MAX {
        lines = format!(
            "{}\n…（后面的省略了）",
            lines.chars().take(SCREEN_MAX).collect::<String>()
        );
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

/// Write a task down; it starts when the turn's reply is stored.
fn task(h: &PhoneHost, args: &Value) -> Result<Value> {
    let thread =
        arg(args, "_thread").ok_or_else(|| anyhow!("这条消息不在任何话题里，不能开始手机任务"))?;
    let goal = arg(args, "goal")
        .ok_or_else(|| anyhow!("goal 不能为空：整件事，带上用户给的关键词、数量、原文"))?;

    let p = pick_phone(&h.store, args)?;
    check_phone_in(&h.store, &h.orch, &p.id)?;
    let account = args
        .get("account")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|who| loop_core::assistant::resolve_account(&h.store, who))
        .transpose()?;
    if let Some(a) = &account {
        anyhow::ensure!(
            a.phone_id == p.id,
            "账号「{}」不在手机「{}」上",
            a.handle,
            p.name
        );
    }
    let asked_research = args
        .get("research")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut pending = h.pending.lock().unwrap();
    let mine = pending.entry(thread.to_string()).or_default();
    if mine
        .iter()
        .any(|id| phone_task::get(&h.store, id).is_ok_and(|e| e.phone_id == p.id))
    {
        bail!(
            "这一轮已经为「{}」登记了一件事：一部手机一次只做一件，等它做完再安排下一件",
            p.name
        );
    }
    let prefs = if account.is_some() {
        vec![]
    } else {
        user_prefs(&h.store)
    };
    // 手机引擎不提供 use_skill；不要把对话技能和全平台流程目录拼成它要执行的目标。
    // 未指定应用时，真正的前台要到接管手机后才能确定，不能跨应用捞历史。
    let app = arg(args, "app");
    let (prefs, left_out) = phone_task::prefs_for(goal, &prefs, loop_core::runlog::now_ms());
    let traces = app
        .and_then(|pkg| {
            loop_core::trace::similar_for(
                &h.store,
                goal,
                Some(pkg),
                2,
                account.as_ref().map(|a| a.id.as_str()),
            )
            .ok()
        })
        .unwrap_or_default();
    let mut brief =
        phone_task::compose_brief(arg(args, "brief").unwrap_or(""), &prefs, left_out, &traces);
    if let Some(depth) = execution_depth(args)? {
        brief.push_str(&format!("\n[LOOP_EXECUTION_DEPTH={depth}]"));
    }
    // A task for a step of the topic's 工作单: which step, and what the steps before it came to. Checked before the task exists.
    let step = args.get("step").and_then(Value::as_i64);
    if let Some(seq) = step {
        let extra = loop_core::plan::brief_for(&h.store, thread, seq)?;
        if extra.is_empty() {
            bail!("工作单里没有第 {seq} 步：先用 plan_set 写一份，或者不填 step");
        }
        brief = format!("{extra}\n{brief}");
    }
    let explore = args
        .get("explore")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let account_read = explore && account.is_some() && args["accountRead"] == true;
    if account_read {
        brief = format!(
            "只读核对当前账号的实际数据。先确认账号与目标一致，给出可见指标、单位、时间范围和缺失项。不得切换账号、互动、提交或修改任何内容。账号不符或需验证时停下交还用户。\n{brief}"
        );
    } else if explore {
        brief = format!(
            "这是摸索，不是办事：只读，目的是摸清「这类事在这个 App 里怎么走」。能搜索、浏览、进详情、选规格、加入购物车；不付款、不提交订单、不发送、不关注点赞。走到收不回的那一步（提交订单、支付、发送、发布）之前停下，把沿途页面的特点和那一步的位置读出来，然后 done。步数有限，别被推荐流带走。\n{brief}"
        );
    }
    let id = phone_task::create_from_chat(
        &h.store,
        thread,
        account.as_ref().map(|a| a.id.as_str()),
        &p.id,
        goal,
        app,
        &brief,
        explore,
    )?;
    if let Some(seq) = step {
        loop_core::plan::attach_errand(&h.store, thread, seq, &id)?;
    }
    mine.push(id.clone());
    Ok(json!({
        "ok": true,
        "errandId": id,
        "phone": p.name,
        "explore": explore,
        "research": false,
        "researchNote": asked_research.then_some("操作教程由对话查阅，手机执行者只核对现场。"),
        "note": if account_read {
            "已登记手机只读任务，结果会返回本话题。尚未取得数据，不重复安排。"
        } else if explore {
            "已经登记，你的回复发出后 Loop 就在手机上开始摸索（只读，不会点付款、发送这类按钮），完成后会返回现场观察。回复里说「我先去摸一遍，摸完告诉你」，不要编结果，也不用等。"
        } else {
            "已经登记，你的回复发出后 Loop 就在手机上开始做，跑完会回到这个话题。回复里说「我去做了，做完告诉你」，不要编结果，也不用等。"
        },
    }))
}

/// What the user said about themselves that is still true: preferences and facts, not the ones that ran out.
fn user_prefs(store: &Store) -> Vec<loop_core::memory::Mem> {
    let now = loop_core::runlog::now_ms();
    loop_core::memory::list(store, loop_core::memory::Scope::User, &["active"])
        .unwrap_or_default()
        .into_iter()
        .filter(|m| {
            m.account_id.is_none()
                && m.persona_id.is_none()
                && m.valid_until.is_none_or(|t| t > now)
        })
        .collect()
}

// app 缺省时允许比较做法；显式 null 表示留在前台，此时还不知道前台包名。
fn matching_playbooks<'a>(
    all: &'a [loop_core::playbook::Playbook],
    goal: &str,
    args: &Value,
    installed: Option<&[&str]>,
) -> Vec<loop_core::playbook::Hit<'a>> {
    if args.get("app").is_some_and(Value::is_null) {
        return Vec::new();
    }
    loop_core::playbook::find(all, goal, arg(args, "app"), installed)
}

#[test]
fn prepare_does_not_switch_apps_for_a_matching_keyword() {
    let dirs = loop_core::playbook::Dirs {
        builtin: Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("../skills/playbooks")),
        user: None,
    };
    let all = loop_core::playbook::all(&dirs);
    let matches = |args: Value| {
        matching_playbooks(&all, "发私信打招呼", &args, None)
            .iter()
            .any(|hit| hit.playbook.app == "com.xingin.xhs")
    };
    assert!(matches(json!({"app": "com.xingin.xhs"})));
    assert!(!matches(json!({"app": "com.ss.android.ugc.aweme"})));
    assert!(!matches(json!({"app": null})));
}

/// What the 对话 needs to know before it hands a task to a phone (`prepare_task`): which apps could do it and are on the
/// phone, which playbooks exist for it (what the user has to decide, which buttons stop it), and what the user has said
/// that bears on it. Facts only: what to ask, what to assume and what to tell the user is for the 对话 to decide.
async fn prepare(h: &PhoneHost, args: &Value) -> Result<Value> {
    let goal =
        arg(args, "goal").ok_or_else(|| anyhow!("goal 不能为空：用户要办的事，用他的原话"))?;

    let phone = pick_phone(&h.store, args).ok();
    // The apps that are there: asked of the phone itself (what a task would see), else what the last check found.
    let mut installed: Option<Vec<(String, String)>> = None;
    if let Some(p) = &phone {
        match Device::new(p.serial.clone(), h.mirrors.clone())
            .openable_apps()
            .await
        {
            Ok(v) => {
                installed = Some(
                    v.into_iter()
                        .map(|pkg| {
                            let n = loop_core::devinfo::app_name(&pkg);
                            (pkg, n)
                        })
                        .collect(),
                )
            }
            Err(x) => {
                log::debug!("prepare_task apps: {x:#}");
                if let Ok(Some(st)) = loop_core::devinfo::latest(&h.store, &p.id)
                    && st.apps_at.is_some()
                {
                    installed = Some(st.apps.into_iter().map(|a| (a.package, a.name)).collect());
                }
            }
        }
    }
    let list: Option<Vec<loop_core::catalog::Installed>> = installed.as_ref().map(|v| {
        v.iter()
            .map(|(p, n)| loop_core::catalog::Installed {
                package: p,
                name: n,
            })
            .collect()
    });
    let target = arg(args, "app");
    let current = args.get("app").is_some_and(Value::is_null);
    let mut cands = loop_core::catalog::candidates(goal, list.as_deref());
    cands.retain(|c| !current && target.is_none_or(|pkg| c.package == pkg));
    let dirs = loop_core::playbook::Dirs::standard(&h.skills);
    let all = loop_core::playbook::all(&dirs);
    let pkgs: Option<Vec<&str>> = installed
        .as_ref()
        .map(|v| v.iter().map(|(p, _)| p.as_str()).collect());
    let hits = matching_playbooks(&all, goal, args, pkgs.as_deref());
    let playbooks: Vec<Value> = hits
        .iter()
        .take(3)
        .map(|hit| {
            let p = hit.playbook;
            let st = loop_core::playbook::state(&dirs, &p.id);
            json!({ "id": p.id, "title": p.title, "app": p.app, "about": p.about, "status": p.status, "verified": p.verified || st.ok > 0, "needs": p.needs, "used": st.ok + st.fail, "worked": st.ok, "failing": st.fail >= 2 && st.ok == 0 })
        })
        .collect();
    let owner = arg(args, "_thread")
        .map(|tid| loop_core::chat::memory_account(&h.store, tid))
        .transpose()?
        .flatten();
    let prefs = if owner.is_some() {
        vec![]
    } else {
        user_prefs(&h.store)
    };
    let (prefs, left_out) = phone_task::prefs_for(goal, &prefs, loop_core::runlog::now_ms());

    let usable = cands.iter().filter(|c| c.installed != Some(false)).count();
    let mut next: Vec<&str> = vec![];
    if current {
        next.push("用户指定当前应用，phone_task 省略 app，从前台继续，不另选应用。");
    } else if let Some(pkg) = target {
        if pkgs.as_ref().is_some_and(|list| !list.contains(&pkg)) {
            next.push("未在可启动列表找到指定应用，先核实，不要改用其他应用。");
        } else {
            next.push("按用户指定的应用操作，做法仅供参考，没有匹配做法也可以直接用 phone_task。");
        }
    } else if cands.is_empty() {
        next.push("可用 get_phone 查找已安装的应用，结合当前画面和任务选择。");
    } else if usable == 0 {
        next.push("能办这件事的 App 手机上都没装：告诉用户，别硬做。");
    } else if usable > 1 {
        next.push("结合用户偏好、上下文和委托选择合适的应用。");
    } else {
        next.push("只有一个 App 能用：直接用它，回复里说一声。");
    }
    let web = loop_core::settings::web_research_on();
    next.push("做法只提供操作经验。结合已有决定和现场补全信息，直接执行。仅在用户要求摸索时使用 explore=true。");
    if web && playbooks.iter().any(|p| p["failing"] == true) {
        next.push("有做法已经失败好几次、一次也没办成过（failing）：用对话的网页搜索技能查证操作线索，结合现场重新判断。");
    }
    Ok(json!({
        "phone": phone.as_ref().map(|p| p.name.as_str()),
        "installedKnown": installed.is_some(),
        "targetApp": target,
        "useForeground": current,
        "candidates": cands,
        "playbooks": playbooks,
        "preferences": prefs,
        "preferencesLeftOut": left_out,
        "webResearch": web,
        "next": next,
    }))
}

/// Forget one of the user's own playbooks (what Loop explored or learned for them), not the ones that come with Loop.
fn forget(h: &PhoneHost, args: &Value) -> Result<Value> {
    let id = arg(args, "id")
        .ok_or_else(|| anyhow!("id 不能为空：做法的 id（prepare_task 的 playbooks 里有）"))?;
    let title = loop_core::playbook::remove(&loop_core::playbook::Dirs::standard(&h.skills), id)?;
    Ok(json!({ "ok": true, "forgotten": title }))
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
    let ext = path
        .extension()
        .map(|x| x.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    [
        "png", "jpg", "jpeg", "webp", "gif", "mp4", "mov", "m4v", "webm", "3gp",
    ]
    .contains(&ext.as_str())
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
            media
                .iter()
                .find(|(name, _)| name == n)
                .map(|(_, p)| p.clone())
                .ok_or_else(|| {
                    anyhow!(
                        "没有叫「{n}」的图片或视频（附过的有：{}）",
                        media
                            .iter()
                            .map(|(n, _)| n.as_str())
                            .collect::<Vec<_>>()
                            .join("、")
                    )
                })
        })
        .collect()
}

pub(crate) fn files_of(h: &PhoneHost, args: &Value) -> Result<Vec<PathBuf>> {
    let thread = arg(args, "_thread").ok_or_else(|| anyhow!("这条消息不在任何话题里"))?;
    let names: Vec<String> = args
        .get("files")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let attached = h
        .files
        .lock()
        .unwrap()
        .get(thread)
        .cloned()
        .unwrap_or_default();
    pick_media(&attached, &names)
}

/// Put the attached pictures or videos on a phone (its gallery), for a task there to work from.
async fn push_media(h: &PhoneHost, args: &Value) -> Result<Value> {
    let p = pick_phone(&h.store, args)?;
    let files = files_of(h, args)?;
    let paths = Device::new(p.serial.clone(), h.mirrors.clone())
        .push_media(CHAT_MEDIA_DIR, &files)
        .await
        .map_err(|x| anyhow!("推不到「{}」：{x:#}", p.name))?;
    Ok(json!({
        "ok": true, "phone": p.name, "count": paths.len(),
        "note": format!("已经推到手机相册的「LoopChat」文件夹（按顺序，{} 个）。接着用 phone_task，goal 里说「从相册的 LoopChat 文件夹里选刚放进去的」那几张图或那个视频。每推一次，这个文件夹里原来的就换掉了。", paths.len()),
    }))
}

/// Chat can create a draft. Approval and scheduling require separate operator actions.
async fn publish_post(h: &PhoneHost, args: &Value) -> Result<Value> {
    let account =
        loop_core::assistant::resolve_account(&h.store, arg(args, "account").unwrap_or(""))?;
    let title =
        arg(args, "title").ok_or_else(|| anyhow!("title 不能为空：笔记标题，最多 20 个字"))?;
    let body =
        arg(args, "body").ok_or_else(|| anyhow!("body 不能为空：笔记正文，最多 1000 个字"))?;
    let files = files_of(h, args)?;
    let media: Vec<String> = files
        .iter()
        .map(|f| f.to_string_lossy().into_owned())
        .collect();
    let post = loop_core::publish::post_from_chat(
        &h.store,
        &account.id,
        &media,
        arg(args, "brief").unwrap_or(title),
        title,
        body,
    )?;
    loop_core::cycle::sync_drafts(&h.store)?;
    let linked = if let Some(thread) = arg(args, "_thread") {
        loop_core::cycle::link_research_caption(
            &h.store,
            &post.content_id,
            thread,
            arg(args, "researchId"),
        )?
    } else {
        false
    };
    Ok(json!({
        "ok": true, "researchLinked": linked, "account": account.handle, "contentId": post.content_id, "draftId": post.draft_id, "published": false,
        "note": "草稿已存入本话题。用户已交办发布时继续通过手机完成。",
    }))
}

#[cfg(test)]
mod media_tests {
    use super::*;

    fn attached() -> Vec<(String, PathBuf)> {
        ["a.png", "clip.mp4", "notes.md"]
            .iter()
            .map(|n| (n.to_string(), PathBuf::from(format!("/Users/me/{n}"))))
            .collect()
    }

    #[test]
    fn no_names_means_every_picture_and_video_but_not_text() {
        let got = pick_media(&attached(), &[]).unwrap();
        assert_eq!(
            got,
            vec![
                PathBuf::from("/Users/me/a.png"),
                PathBuf::from("/Users/me/clip.mp4")
            ]
        );
    }

    #[test]
    fn a_name_is_looked_up_and_a_wrong_one_says_what_there_is() {
        assert_eq!(
            pick_media(&attached(), &["clip.mp4".into()]).unwrap(),
            vec![PathBuf::from("/Users/me/clip.mp4")]
        );
        let e = pick_media(&attached(), &["nope.png".into()])
            .unwrap_err()
            .to_string();
        assert!(
            e.contains("nope.png") && e.contains("a.png、clip.mp4") && !e.contains("notes.md"),
            "{e}"
        );
        // A text file is not media, even when asked for by name.
        assert!(pick_media(&attached(), &["notes.md".into()]).is_err());
        assert!(
            pick_media(&[], &[])
                .unwrap_err()
                .to_string()
                .contains("没有附过")
        );
    }

    #[test]
    fn a_message_with_files_replaces_the_set_and_one_without_keeps_it() {
        let files: ThreadFiles = Arc::default();
        remember_files(&files, "t1", &["/x/a.png".into(), "/x/b.png".into()]);
        remember_files(&files, "t1", &[]);
        assert_eq!(
            files.lock().unwrap()["t1"].len(),
            2,
            "no new files: what was attached stays"
        );
        remember_files(&files, "t1", &["/x/c.mp4".into()]);
        assert_eq!(
            files.lock().unwrap()["t1"],
            vec![("c.mp4".to_string(), PathBuf::from("/x/c.mp4"))]
        );
        assert!(files.lock().unwrap().get("t2").is_none());
    }
}

/// Read a stored receipt without acquiring the phone or restarting a task.
fn result_page(store: &Store, args: &Value) -> Result<Value> {
    let thread = arg(args, "_thread").ok_or_else(|| anyhow!("缺少当前话题"))?;
    let id = arg(args, "id").ok_or_else(|| anyhow!("缺少原任务编号"))?;
    let task = phone_task::get(store, id)?;
    let depth_waiting = task.status == "asking"
        && task
            .question
            .as_ref()
            .is_some_and(|q| q["assistance"] == "execution_depth");
    anyhow::ensure!(
        task.thread_id == thread && (task.is_over() || depth_waiting),
        "当前话题没有这条可读取的任务"
    );
    let result = task
        .result
        .as_deref()
        .ok_or_else(|| anyhow!("没有保存可读取的结果"))?;
    let offset = args
        .get("offset")
        .map_or(Some(0), Value::as_u64)
        .ok_or_else(|| anyhow!("起点无效"))?;
    let mut chars = result.chars().skip(usize::try_from(offset)?);
    let page: String = chars.by_ref().take(6000).collect();
    let next = chars.next().map(|_| offset + 6000);
    Ok(
        json!({"ok":true,"errandId":id,"taskStatus":task.status,"taskError":task.error,
        "offset":offset,"result":page,"nextOffset":next}),
    )
}

/// Stop a task of this thread (the card also has 停止).
fn stop(h: &PhoneHost, args: &Value) -> Result<Value> {
    let thread = arg(args, "_thread").ok_or_else(|| anyhow!("这条消息不在任何话题里"))?;
    let id = arg(args, "id").ok_or_else(|| anyhow!("id 不能为空：phone_task 返回的 errandId"))?;
    let e = phone_task::get(&h.store, id)?;
    anyhow::ensure!(e.thread_id == thread, "这件事不在这个话题里");
    anyhow::ensure!(
        !h.pending
            .lock()
            .unwrap()
            .get(thread)
            .is_some_and(|ids| ids.iter().any(|new| new == id)),
        "不能把本轮新登记的任务作为旧任务停止，请核对原任务编号"
    );
    anyhow::ensure!(!e.is_over(), "这件事已经结束，请查看任务卡片");
    let stopping = phone_task::stop_with_reason(&h.store, id, "对话请求停止了这项任务")?;
    if !stopping && let Ok(x) = phone_task::get(&h.store, id) {
        h.bus.emit("errand", &x);
    }
    Ok(json!({ "ok": true, "errandId":id, "note": if stopping {
        "停止请求已发出，等这项任务结束后再安排替代任务。"
    } else { "这项任务已停止。" } }))
}

/// What `adb_shell` may print back to the model.
const ADB_OUT_MAX: usize = 12_000;

/// Words that turn a `dumpsys <service>` into a change (`dumpsys battery set …`, `deviceidle force-idle`).
const DUMPSYS_CHANGES: &[&str] = &[
    "set",
    "reset",
    "unplug",
    "enable",
    "disable",
    "force-idle",
    "unforce",
    "step",
    "whitelist",
    "clear",
    "kill",
    "stop",
    "start",
    "add",
    "remove",
];

/// The commands `adb_shell` runs: only ones that read. This is the check that makes the tool read-level, so
/// it lets through what is listed and refuses everything else (no `;` `&` `|` `<` `>` `$` `` ` ``, no `\`, no brackets, no new lines).
pub fn adb_read_only(cmd: &str) -> Result<()> {
    let cmd = cmd.trim();
    if cmd.is_empty() {
        bail!("command 不能为空");
    }
    if let Some(c) = cmd.chars().find(|c| ";&|<>$`\\()\n\r".contains(*c)) {
        bail!(
            "命令里不能有「{}」：一次只执行一条简单的只读命令，不能拼接、重定向或嵌套",
            c.escape_default()
        );
    }
    let t: Vec<&str> = cmd.split_whitespace().collect();
    let ok = match t[0] {
        "getprop" => t.len() <= 2,
        "settings" => {
            matches!(t.get(1), Some(&"get") | Some(&"list")) && (3..=4).contains(&t.len())
        }
        "wm" => matches!(t.as_slice(), ["wm", "size"] | ["wm", "density"]),
        "pm" => t.get(1) == Some(&"list"),
        "cmd" => t.get(1) == Some(&"package") && t.get(2) == Some(&"query-activities"),
        "dumpsys" => t.len() >= 2 && !t[1..].iter().any(|a| DUMPSYS_CHANGES.contains(a)),
        _ => false,
    };
    if !ok {
        bail!(
            "adb_shell 只能执行这些只读命令：dumpsys <服务>、pm list …、settings get <表> <键>、getprop [键]、wm size、wm density、cmd package query-activities …。「{cmd}」不在里面"
        );
    }
    Ok(())
}

/// A read-only question to a phone (`adb shell <command>`).
async fn adb(h: &PhoneHost, args: &Value) -> Result<Value> {
    let command =
        arg(args, "command").ok_or_else(|| anyhow!("command 不能为空：例如 dumpsys battery"))?;
    adb_read_only(command)?;
    let p = pick_phone(&h.store, args)?;
    let phone = h.orch.phone_handle(&p.id)?;
    let out = loop_device::adb::run_serial(phone.serial(), &["shell", command])
        .await
        .map_err(|e| anyhow!("在「{}」上执行失败：{e:#}", p.name))?;
    let total = out.chars().count();
    let text: String = out.chars().take(ADB_OUT_MAX).collect();
    Ok(
        json!({ "phone": p.name, "output": text, "truncated": (total > ADB_OUT_MAX).then_some(format!("输出有 {total} 个字，只给了前 {ADB_OUT_MAX} 个：换个更具体的命令")) }),
    )
}

#[test]
fn result_pages_are_scoped_and_preserve_unicode() -> Result<()> {
    let store = Store::memory()?;
    store.ensure_dev_phone("fake")?;
    let tid = loop_core::chat::new_thread(&store, "结果", &[])?;
    let id = phone_task::create(&store, &tid, "m", "fake", "采集", None)?;
    let args = json!({"_thread":tid,"id":id});
    assert!(result_page(&store, &args).is_err());
    let text = "汉".repeat(5999) + "👍结尾";
    store.conn().execute(
        "UPDATE errand SET status='failed',result=?1 WHERE id=?2",
        [&text, &id],
    )?;
    let first = result_page(&store, &args)?;
    let last = result_page(
        &store,
        &json!({"_thread":tid,"id":id,"offset":first["nextOffset"]}),
    )?;
    assert_eq!(last["result"], "结尾");
    assert!(last["nextOffset"].is_null());
    assert!(result_page(&store, &json!({"_thread":"other","id":id})).is_err());
    Ok(())
}

#[test]
fn chat_can_register_tasks_but_has_no_direct_ui_commands() {
    let mut names = TOOLS.to_vec();
    names.sort_unstable();
    assert_eq!(
        names,
        [
            "forget_playbook",
            "phone_adb",
            "phone_push_media",
            "phone_screen",
            "phone_task",
            "phone_task_result",
            "phone_task_stop",
            "prepare_task",
            "publish_post",
            "run_sma",
            "sma_describe",
            "sma_search"
        ]
    );
}

#[cfg(test)]
mod adb_tests {
    use super::adb_read_only;

    #[test]
    fn reads_pass() {
        for c in [
            "dumpsys battery",
            "dumpsys window displays",
            "pm list packages -3",
            "settings get secure android_id",
            "getprop",
            "getprop ro.build.version.release",
            "wm size",
            "wm density",
            "cmd package query-activities --brief -a android.intent.action.VIEW",
        ] {
            assert!(adb_read_only(c).is_ok(), "{c}");
        }
    }

    #[test]
    fn changes_and_chaining_are_refused() {
        for c in [
            "",
            "rm -rf /sdcard",
            "pm uninstall com.x",
            "pm list packages; rm -rf /sdcard",
            "getprop && reboot",
            "dumpsys battery | cat",
            "dumpsys battery set level 5",
            "dumpsys deviceidle force-idle",
            "settings put global x 1",
            "wm size 100x100",
            "wm size reset",
            "getprop $(reboot)",
            "getprop `reboot`",
            "dumpsys battery > /sdcard/x",
            "cmd package install x",
            "input tap 1 1",
            "dumpsys",
            "getprop\nreboot",
            "cmd activity start x",
            "am start -n com.example/.MainActivity",
            "monkey -p com.example 1",
            "input swipe 0 0 10 10",
        ] {
            assert!(adb_read_only(c).is_err(), "should refuse: {c:?}");
        }
    }
}
