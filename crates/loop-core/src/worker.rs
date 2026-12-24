//! Headless Rust process. The host owns the lifetime pipe and restarts failed workers.
use crate::{Store, agent::sidecar::Sidecar, agent_profile as jobs, cycle::review, runlog::now_ms};
use anyhow::{Context, Result};
use loop_protocol::core::{Request, Response};
use std::{
    fs::OpenOptions,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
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
    store.refresh_social_previews_once()?;
    let skills = std::env::var_os("LOOP_SKILLS_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("skills"));
    if let Some(user) = std::env::var_os("LOOP_USER_SKILLS_DIR") {
        crate::teach::set_user_dir(user.into());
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
            line = input.next_line() => {
                let Some(line) = line? else { break };
                if line == "stop" { break; }
                let request: Request<serde_json::Value> = match serde_json::from_str(&line) {
                    Ok(request) => request,
                    Err(_) => { eprintln!("无法识别核心进程请求"); continue; }
                };
                let command: crate::ipc::Command = match serde_json::from_value(request.command) {
                    Ok(command) => command,
                    Err(error) => {
                        let response = Response { id: request.id, result: Err(error.to_string()) };
                        println!("{}", serde_json::to_string(&response)?);
                        continue;
                    }
                };
                let notify = command.changes_state();
                let result = command.execute(&store, &skills).map_err(|error|format!("{error:#}"));
                let changed = notify && result.is_ok();
                println!("{}",serde_json::to_string(&Response{id:request.id,result})?);
                if changed { println!("changed"); }
            },
            result = running.join_next(), if !running.is_empty() => {
                result.unwrap()??;
                println!("changed");
            }
            _ = reviews.tick() => {
                match crate::cycle::tick(&store, crate::runlog::now_ms()) {
                    Ok(true) => println!("changed"),
                    Ok(false) => (),
                    Err(error) => { eprintln!("运营复盘失败：{error:#}"); continue; }
                }
                if running.len() < 3 {
                    match review::claim(&store, now_ms()) {
                        Ok(Some(job)) => {
                            let store = store.clone();
                            let program = program.clone();
                            let args = args.clone();
                            let skills = skills.clone();
                            running.spawn(async move {
                                if let Err(error) = analyze(&store, &job, program, args, &skills).await {
                                    if let Err(e) = review::retry(&store, &job, &error.to_string(), now_ms()) {
                                        eprintln!("复盘重试登记失败：{e:#}");
                                    }
                                }
                                Ok(())
                            });
                        }
                        Ok(None) => (),
                        Err(error) => eprintln!("复盘领取失败：{error:#}"),
                    }
                }
            }
            _ = schedule.tick() => {
                let events = crate::orchestrator::schedule_due(&store,&skills,crate::runlog::now_ms())?;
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
    let goal = crate::task_intent::goal(store, &request.intent_id)?;
    let mut params = serde_json::to_value(request)?;
    params["goal"] = goal.into();
    crate::billing::check(store, None, crate::billing::BUDGET_TZ_MIN)?;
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

async fn analyze(
    store: &Store,
    job: &review::Job,
    program: PathBuf,
    args: Vec<String>,
    skills: &Path,
) -> Result<()> {
    crate::billing::check(store, Some(&job.account), crate::billing::BUDGET_TZ_MIN)?;
    let request = job.request(store, skills)?;
    let agent = Sidecar::spawn(program, args, vec![]).await?;
    let start = std::time::Instant::now();
    let result = agent.call("account_research", request).await?;
    let usage = serde_json::from_value(result["usage"].clone()).ok();
    crate::runlog::record_call(
        store,
        Some(&job.account),
        None,
        None,
        "account_research",
        result["model"].as_str().unwrap_or_default(),
        usage.as_ref(),
        result["costCny"].as_f64().unwrap_or_default(),
        start.elapsed().as_millis() as u64,
    )?;
    for id in result["used"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str())
    {
        crate::chat::usage::record(store, id);
    }
    if let Err(error) = review::finish(store, job, &result, now_ms()) {
        // The provider has already billed us. Invalid evidence must wait for a changed batch.
        review::finish(
            store,
            job,
            &serde_json::json!({"error":error.to_string()}),
            now_ms(),
        )?;
    }
    Ok(())
}
