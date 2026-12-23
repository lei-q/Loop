//! A single Rust worker owns the durable specialist queue for this database.
//! The desktop supplies a lifetime pipe. EOF stops intake and drains accepted work.
use crate::{bus::EventBus, engine::Paths};
use anyhow::{Context, Result};
use loop_core::{Store, agent::sidecar::Sidecar, agent_profile as jobs};
use std::{
    fs::OpenOptions,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    task::JoinSet,
};

pub const FLAG: &str = "--loop-core-worker";

pub fn run() -> Result<()> {
    let mut args = std::env::args_os().skip(2);
    let db = PathBuf::from(args.next().context("缺少工作库路径")?);
    let agent = PathBuf::from(args.next().context("缺少模型进程路径")?);
    let args = args.map(|s| s.to_string_lossy().into_owned()).collect();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    runtime.block_on(serve(&db, agent, args))
}

async fn serve(db: &Path, program: PathBuf, args: Vec<String>) -> Result<()> {
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(db.with_added_extension("worker.lock"))?;
    lock.try_lock().context("本机任务队列已由另一个进程接管")?;
    let store = Arc::new(Store::open(db)?);
    jobs::install_builtin(&store)?;
    jobs::recover(&store)?;
    let skills = std::env::var_os("LOOP_SKILLS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("skills"));
    if let Some(user) = std::env::var_os("LOOP_USER_SKILLS_DIR") {
        loop_core::teach::set_user_dir(user.into());
    }
    let mut reviews = tokio::time::interval(Duration::from_secs(60));
    let mut schedule = tokio::time::interval(Duration::from_secs(2));
    let mut input = BufReader::new(tokio::io::stdin()).lines();
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    let mut running = JoinSet::new();
    let mut model: Option<Arc<Sidecar>> = None;
    println!("ready");
    loop {
        tokio::select! {
            line = input.next_line() => if line?.is_none_or(|s|s=="stop") { break; },
            result = running.join_next(), if !running.is_empty() => {
                result.unwrap()??;
                println!("changed");
            }
            _ = reviews.tick() => {
                match loop_core::cycle::tick(&store, loop_core::runlog::now_ms()) {
                    Ok(true) => println!("changed"),
                    Ok(false) => (),
                    Err(error) => eprintln!("运营复盘失败：{error:#}"),
                }
            }
            _ = schedule.tick() => {
                let events = loop_core::orchestrator::schedule_due(&store,&skills,loop_core::runlog::now_ms())?;
                if !events.is_empty() { println!("changed"); }
            }
            _ = tick.tick(), if running.len() < 3 => {
                for (run_id,_,_) in jobs::queued(&store)?.into_iter().take(3-running.len()) {
                    if !jobs::claim(&store, &run_id)? { continue; }
                    if model.as_ref().is_none_or(|agent| agent.is_dead()) {
                        match Sidecar::spawn(program.clone(), args.clone(), vec![]).await {
                            Ok(sidecar) => model = Some(sidecar),
                            Err(error) => {
                                jobs::finish(&store, &run_id, &failure(error))?;
                                println!("changed");
                                continue;
                            }
                        }
                    }
                    let agent = model.as_ref().unwrap().clone();
                    let store = store.clone();
                    running.spawn(async move {
                        match dispatch(&store, &run_id, &agent).await {
                            Ok((response, charge)) => jobs::finish_billed(&store, &run_id, &response, charge),
                            Err(error) => jobs::finish(&store, &run_id, &failure(error)),
                        }
                    });
                }
                if running.is_empty() { model = None; }
            }
        }
    }
    while let Some(result) = running.join_next().await {
        result??;
    }
    Ok(())
}

fn failure(error: anyhow::Error) -> jobs::ResultEnvelope {
    jobs::ResultEnvelope {
        status: "failed".into(),
        summary: error.to_string(),
        artifacts: vec![],
        evidence: vec![],
        warnings: vec![],
        recommendations: vec![],
    }
}

async fn dispatch(
    store: &Store,
    run: &str,
    agent: &Sidecar,
) -> Result<(jobs::ResultEnvelope, Option<jobs::Charge>)> {
    let request = jobs::request(store, run)?;
    let goal = loop_core::task_intent::goal(store, &request.intent_id)?;
    let mut params = serde_json::to_value(request)?;
    params["goal"] = goal.into();
    loop_core::billing::check(store, None, crate::engine::BUDGET_TZ_MIN)?;
    let start = std::time::Instant::now();
    let response = agent.call("agent_delegate", params).await?;
    let charge = match response.get("usage") {
        Some(usage) => Some(jobs::Charge {
            model: response["model"].as_str().unwrap_or_default().to_owned(),
            usage: serde_json::from_value(usage.clone())?,
            cost_cny: response["costCny"].as_f64().unwrap_or_default(),
            ms: start.elapsed().as_millis() as i64,
        }),
        None => None,
    };
    Ok((serde_json::from_value(response)?, charge))
}

pub fn supervise(db: PathBuf, paths: &Paths, bus: EventBus, stop: Arc<AtomicBool>) {
    let (program, args) = paths.agent.clone();
    let settings = paths.settings.clone();
    let skills = paths.skills.clone();
    let user_skills = paths.runs.with_file_name("skills");
    tauri::async_runtime::spawn(async move {
        let mut delay = 1;
        while !stop.load(Ordering::SeqCst) {
            let result: Result<()> = async {
                let mut cmd = Command::new(std::env::current_exe()?);
                #[cfg(windows)]
                cmd.creation_flags(0x08000000);
                let mut child = cmd.arg(FLAG).arg(&db).arg(&program).args(&args).env("LOOP_SETTINGS",&settings)
                    .env("LOOP_SKILLS_DIR",&skills).env("LOOP_USER_SKILLS_DIR",&user_skills)
                    .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
                let mut stdout = BufReader::new(child.stdout.take().context("核心进程输出不可用")?).lines();
                loop {
                    tokio::select! {
                        line = stdout.next_line() => match line?.as_deref() {
                            Some("ready") => { log::info!("Loop Core ready pid={:?}",child.id()); delay = 1; }
                            Some("changed") => { bus.emit("changed",serde_json::json!([])); }
                            Some(_) => (),
                            None => break,
                        },
                        _ = tokio::time::sleep(Duration::from_secs(1)) => if stop.load(Ordering::SeqCst) { break; }
                    }
                }
                drop(child.stdin.take());
                let status = child.wait().await?;
                anyhow::ensure!(status.success(),"核心进程退出 {status}");
                Ok(())
            }.await;
            if let Err(error) = result {
                log::warn!("核心进程：{error:#}");
            }
            tokio::time::sleep(Duration::from_secs(delay)).await;
            delay = (delay * 2).min(30);
        }
    });
}
