//! 排程不创建对话任务，也不再次申请已被调度器占用的手机。
use super::{
    account,
    catalog::{Request, Script},
    runner,
};
use crate::engine::AgentSlot;
use anyhow::{Result, ensure};
use loop_core::{Store, orchestrator::McpRun};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[cfg(test)]
pub(crate) async fn browse(
    store: Arc<Store>,
    shutdown: Arc<AtomicBool>,
    run: McpRun,
) -> Result<String> {
    browse_with_agent(store, shutdown, run, None).await
}

pub(crate) async fn browse_with_agent(
    store: Arc<Store>,
    shutdown: Arc<AtomicBool>,
    run: McpRun,
    agent: Option<Arc<AgentSlot>>,
) -> Result<String> {
    ensure!(
        run.call.server == "sma" && run.call.tool == "sma_run",
        "不支持的插件任务"
    );
    let script: Script = serde_json::from_value(run.call.arguments["script"].clone())?;
    let mut job = Request {
        expected_handle: String::new(),
        script,
        account: run.account.clone(),
        phone: Some(run.phone.clone()),
        thread: run.id.clone(),
        allow: serde_json::from_value(run.call.arguments["allow"].clone())?,
        params: serde_json::from_value(run.call.arguments["params"].clone())?,
    };
    job.validate()?;
    let interrupt = || run.interrupted.load(Ordering::SeqCst) || shutdown.load(Ordering::SeqCst);
    let a = account(&store, &job)?;
    job.expected_handle = a.handle.clone();
    let p = loop_core::assistant::resolve_phone(&store, &run.phone)?;
    ensure!(
        a.id == run.account
            && a.phone_id == run.phone
            && p.id == run.phone
            && p.serial == run.serial,
        "账号或手机绑定已变化，未启动 SMA"
    );
    ensure!(
        !run.takeover.is_held() && !interrupt(),
        "手机已被接管或任务已取消"
    );
    let token = CancellationToken::new();
    let work = runner::execute_with_agent(
        &run.id,
        &job,
        &run.serial,
        token.clone(),
        &run.takeover,
        true,
        agent,
        || {
            let bound = account(&store, &job)?;
            let phone = loop_core::assistant::resolve_phone(&store, &run.phone)?;
            ensure!(
                !interrupt()
                    && !run.takeover.is_held()
                    && bound.handle == job.expected_handle
                    && bound.id == run.account
                    && bound.phone_id == run.phone
                    && phone.serial == run.serial,
                "任务已取消或绑定已变化"
            );
            if run.call.publication.is_some() {
                let checkpoint: String = store.conn().query_row(
                    "SELECT checkpoint FROM run WHERE id=?1 AND status='running'",
                    [&run.id],
                    |row| row.get(0),
                )?;
                let checked = loop_core::sma::schedule::resolve(
                    &store,
                    &run.id,
                    &run.account,
                    "xhs.publish",
                    &serde_json::Value::Null,
                    Some(&serde_json::from_str(&checkpoint)?),
                );
                ensure!(
                    checked.transpose()?.as_ref() == Some(&run.call),
                    "发布已取消或排期已变化"
                );
            }
            Ok(())
        },
        |event| {
            if let runner::Progress::Step(text) = event {
                log::info!("SMA scheduled {}: {text}", run.id);
            }
            Ok(())
        },
    );
    tokio::pin!(work);
    let watch = async {
        while !interrupt() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    let output = tokio::select! {biased;
        _=watch=>{token.cancel();work.await},
        result=&mut work=>result,
    }?;
    super::business::save_snapshot(&store, &output, &run.id)?;
    Ok(output.summary)
}

/// 显式验收：生产调度循环、真实时钟和脚本；独立的临时库仅有一台手机和一条日程。
/// 不调用 trigger，不改写 next_at，不启动模型。仅在单独的测试进程运行。
#[cfg(test)]
#[tokio::test]
#[ignore = "真机：仅在明确授权后运行一次 60 秒小红书纯浏览，需独立临时配置"]
async fn sma_schedule_acceptance() -> Result<()> {
    use anyhow::Context;
    use loop_core::{
        agent::NoAgent,
        orchestrator::{Config, Orchestrator},
        runlog, spaces, view,
    };
    use loop_device::{adb, reader, uitree::UiTree};
    use std::{env, fs, path::PathBuf, sync::atomic::AtomicUsize, time::Instant};
    use tokio::time::{sleep, timeout};

    let settings = PathBuf::from(env::var_os("LOOP_SETTINGS").context("请指定隔离配置")?);
    let dir = settings.parent().context("缺少配置目录")?.canonicalize()?;
    ensure!(
        dir.parent() == Some(env::temp_dir().canonicalize()?.as_path())
            && dir
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("loop-schedule.")
    );
    let serial = env::var("SMA_BROWSE_SERIAL")?;
    ensure!(crate::sma::catalog::safe_serial(&serial));
    ensure!(
        env::var("SMA_SCHEDULE_CONFIRM").as_deref() == Ok("scheduled-once-60s"),
        "未授权真机验收"
    );
    let db = dir.join("acceptance.db");
    fs::File::create_new(&db)?;
    let store = Arc::new(Store::open(&db)?);
    let account = store.add_platform_account(&serial, "cn", "验收账号", "xhs")?;
    let orch = Orchestrator::new(
        store.clone(),
        Arc::new(NoAgent),
        Arc::new(|_| panic!("本次不应调用 YAML 手机执行器")),
        Config {
            skills_dir: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../skills"),
            ..Default::default()
        },
    );
    let stop = Arc::new(AtomicBool::new(false));
    let calls = Arc::new(AtomicUsize::new(0));
    let bound = serial.clone();
    let invocations = calls.clone();
    let db_store = store.clone();
    let shutdown = stop.clone();
    orch.register_mcp(
        "sma",
        loop_core::sma::schedule::resolve,
        Arc::new(move |run| {
            let valid = run.call.arguments["params"]["run_seconds"]
                .as_u64()
                .unwrap() as u32
                == 60
                && run.serial == bound
                && run.phone == bound
                && invocations.fetch_add(1, Ordering::SeqCst) == 0;
            let store = db_store.clone();
            let stop = shutdown.clone();
            Box::pin(async move {
                ensure!(valid, "拒绝错误目标、参数或重复调度");
                let packages =
                    adb::run_serial(&run.serial, &["shell", "pm", "list", "packages", "-e"])
                        .await?;
                for pkg in [
                    "com.xingin.xhs",
                    "io.appium.uiautomator2.server",
                    "io.appium.uiautomator2.server.test",
                ] {
                    ensure!(
                        packages
                            .lines()
                            .any(|s| s.trim() == format!("package:{pkg}")),
                        "缺少预装组件"
                    );
                }
                let mut read = reader::dump(&run.serial).await;
                for _ in 0..3 {
                    if !read
                        .as_ref()
                        .is_err_and(|e| e.to_string().contains("no active window"))
                    {
                        break;
                    }
                    sleep(Duration::from_millis(500)).await;
                    read = reader::dump(&run.serial).await;
                }
                let xml = read?;
                reader::stop(&run.serial).await;
                let tree = UiTree::parse(&xml)?;
                ensure!(
                    tree.nodes.iter().any(
                        |n| n.package == "com.xingin.xhs" && (n.text == "我" || n.desc == "我")
                    ) && loop_core::policy::detect_human_only(&tree, &[]).is_none(),
                    "到期时小红书未在主界面或需要人工处理"
                );
                for label in ["首页", "发现"] {
                    ensure!(
                        tree.nodes.iter().any(|n| n.package == "com.xingin.xhs"
                            && n.selected
                            && (n.text == label || n.desc == label)),
                        "到期时未选中{label}，不执行滑动"
                    );
                }
                ensure!(!stop.load(Ordering::SeqCst), "已取消验收");
                eprintln!(
                    "到期检查通过，交给真实 SMA 执行器，时长 {} 秒",
                    run.call.arguments["params"]["run_seconds"]
                        .as_u64()
                        .unwrap() as u32
                );
                browse(store, stop, run).await
            })
        }),
    );
    // 设为至少 12 秒后的首个整分钟。用旧日程标识验证强制分流，而非直接指定脚本。
    let due = (runlog::now_ms() + 12_000).div_euclid(60_000) * 60_000 + 60_000;
    let minute = (due / 60_000 + 480).rem_euclid(1440);
    let schedule = format!("at {:02}:{:02}", minute / 60, minute % 60);
    let job = spaces::assign(
        &store,
        &account,
        "xhs.warmup",
        &schedule,
        None,
        serde_json::json!({"topics":[],"like":false,"follow":false,"run_seconds":60}),
    )?;
    let service = tokio::spawn(orch.clone().serve(stop.clone()));
    let start = Instant::now();
    let mut initialized = false;
    let mut locked = false;
    let mut events = Vec::new();
    loop {
        for ev in orch.drain_events() {
            eprintln!("{} ms: {} {}", runlog::now_ms() - due, ev.kind, ev.detail);
            events.push(ev.kind);
        }
        let now = runlog::now_ms();
        let jobs = view::jobs(&store, &account)?;
        if !initialized && jobs[0].next_at.is_some() {
            ensure!(jobs[0].next_at == Some(due) && now < due && calls.load(Ordering::SeqCst) == 0);
            ensure!(view::runs(&store, None, None, 0)?.is_empty());
            initialized = true;
            eprintln!("{schedule} 自然到期前无运行，距离到期 {} ms", due - now);
        }
        if !orch.is_idle() && reader::read_permit(&serial).is_err() {
            locked = true;
        }
        if calls.load(Ordering::SeqCst) > 0 && orch.is_idle() {
            break;
        }
        if events.iter().any(|s| s == "failed" || s == "cancelled") && orch.is_idle() {
            break;
        }
        if now > due + 180_000 || dir.join("stop").exists() {
            ensure!(calls.load(Ordering::SeqCst) > 0, "到期前已取消或未触发");
            stop.store(true, Ordering::SeqCst);
        }
        ensure!(start.elapsed() < Duration::from_secs(315), "验收超时");
        sleep(Duration::from_millis(250)).await;
    }
    stop.store(true, Ordering::SeqCst);
    timeout(Duration::from_secs(6), service).await???;
    let runs = view::runs(&store, None, None, 0)?;
    let jobs = view::jobs(&store, &account)?;
    ensure!(runs.len() == 1 && jobs.len() == 1 && calls.load(Ordering::SeqCst) == 1);
    let r = &runs[0];
    let j = &jobs[0];
    eprintln!(
        "状态={}，执行耗时={} ms，错误={:?}",
        r.status,
        r.ended_at.unwrap_or_default() - r.started_at.unwrap_or_default(),
        r.error
    );
    ensure!(
        initialized
            && locked
            && r.status == "done"
            && r.planned_at == Some(due)
            && r.started_at.is_some_and(|t| t >= due)
    );
    ensure!(j.id == job && j.next_at == Some(due + 86_400_000) && j.runs_30d == 1 && j.ok_30d == 1);
    let trace = runlog::trace(&store, &r.id)?;
    ensure!(
        trace.len() == 1
            && trace[0].step_path == "sma.execute"
            && trace[0].result == "ok"
            && !trace[0].used_ai
            && trace[0].ai_calls == 0
    );
    let data: serde_json::Value = serde_json::from_str(&trace[0].action)?;
    ensure!(
        data["script"] == Script::Browse.id()
            && data["summary"]
                .as_str()
                .is_some_and(|s| s.contains("向上滑动"))
    );
    ensure!(
        events.iter().filter(|s| *s == "queued").count() == 1
            && events.iter().filter(|s| *s == "start").count() == 1
            && !events.iter().any(|s| s == "retry")
    );
    eprintln!("同设备互斥={locked}，下次同一时刻，统计=1/1");
    // 调度已停止。不让读屏检查失败阻止临时日程的删除。
    loop_core::tasks::delete_job(&store, &job)?;
    ensure!(view::jobs(&store, &account)?.is_empty());
    check_returned_screen(&serial).await
}

#[cfg(test)]
async fn check_returned_screen(serial: &str) -> Result<()> {
    use loop_device::{reader, uitree::UiTree};
    let t = std::time::Instant::now();
    let after = reader::dump(serial).await;
    reader::stop(serial).await;
    ensure!(
        UiTree::parse(&after?)?
            .nodes
            .iter()
            .any(|n| n.package == "com.xingin.xhs")
    );
    eprintln!("归还后读屏并释放 {} ms", t.elapsed().as_millis());
    Ok(())
}

/// 对已完成的一次验收只复查记录和读屏；不启动调度或脚本。
#[cfg(test)]
#[tokio::test]
#[ignore = "仅核查独立验收库及指定测试机的 reader，不提交任务"]
async fn sma_schedule_verify_return_only() -> Result<()> {
    use anyhow::Context;
    use loop_core::{runlog, view};
    use std::env;
    let dir = std::path::PathBuf::from(env::var_os("LOOP_SETTINGS").context("缺少独立配置")?)
        .parent()
        .unwrap()
        .canonicalize()?;
    ensure!(
        dir.parent() == Some(env::temp_dir().canonicalize()?.as_path())
            && dir
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("loop-schedule.")
    );
    let serial = env::var("SMA_BROWSE_SERIAL")?;
    ensure!(crate::sma::catalog::safe_serial(&serial));
    let db = dir.join("acceptance.db");
    ensure!(db.is_file() && !db.is_symlink());
    let store = Store::open(&db)?;
    let runs = view::runs(&store, None, None, 0)?;
    ensure!(runs.len() == 1 && runs[0].status == "done" && runs[0].phone_id == serial);
    let steps = runlog::trace(&store, &runs[0].id)?;
    ensure!(
        steps.len() == 1
            && steps[0].step_path == "sma.execute"
            && steps[0].result == "ok"
            && !steps[0].used_ai
    );
    let acc = runs[0].account_id.as_deref().context("无验收账号")?;
    for job in view::jobs(&store, acc)? {
        ensure!(
            job.skill_id == "xhs.warmup"
                && job.next_at == runs[0].planned_at.map(|p| p + 86_400_000)
                && job.ok_30d == 1
                && job.runs_30d == 1
        );
        loop_core::tasks::delete_job(&store, &job.id)?;
    }
    ensure!(view::jobs(&store, acc)?.is_empty());
    check_returned_screen(&serial).await
}
