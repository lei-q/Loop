//! Headless Rust process. The host owns the lifetime pipe and restarts failed workers.
use crate::{Store, agent::sidecar::Sidecar, cycle::review, runlog::now_ms};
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
    retire_legacy_runs(&store)?;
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
    let mut running = JoinSet::<Result<()>>::new();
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
        }
    }
    while let Some(result) = running.join_next().await {
        result??;
    }
    Ok(())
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

// Pre-single-agent installations may have unfinished read-only analyses.
// Keep all input/output and the intent, but never replay the old worker after upgrade.
fn retire_legacy_runs(store: &Store) -> Result<()> {
    use rusqlite::params;
    let mut conn = store.conn();
    let tx = conn.transaction()?;
    let ids = {
        let mut query = tx.prepare(
            "SELECT DISTINCT i.id FROM task_intent i JOIN agent_run a ON a.intent_id=i.id
             WHERE a.status IN ('queued','running') AND i.status IN ('queued','planning','running')",
        )?;
        query
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    let note = "升级前的后台分析尚未完成，已暂停。可在此话题让 LOOP 继续分析。";
    tx.execute(
        "UPDATE agent_run SET status='cancelled',error=?1,updated_at=?2 WHERE status IN ('queued','running')",
        params![note, now_ms()],
    )?;
    for id in ids {
        crate::task_intent::set_result_conn(&tx, &id, "waiting", Some(note), None)?;
        tx.execute(
            "INSERT INTO message(id, thread_id, role, text, refs, at)
             SELECT ?1,thread_id,'loop',?2 || char(10) || goal,'null',?3 FROM task_intent WHERE id=?4",
            params![crate::runlog::new_id("msg"), note, now_ms(), id],
        )?;
    }
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrade_preserves_history_and_pauses_only_unfinished_analyses_once() -> Result<()> {
        let store = Store::memory()?;
        let thread = crate::chat::new_thread(&store, "分析", &[])?;
        let intent = crate::task_intent::create(&store, &thread, "看表现", None, None, None)?;
        store.conn().execute_batch(
            "INSERT INTO agent_profile(id,name,role,backend,created_at,updated_at)
             VALUES('old','old','test','loop',1,1);",
        )?;
        for status in ["completed", "running", "queued"] {
            store.conn().execute(
                "INSERT INTO agent_run(id,intent_id,agent_id,input,status,created_at,updated_at)
                 VALUES(?1,?2,'old','{}',?1,1,1)",
                rusqlite::params![status, intent],
            )?;
        }
        retire_legacy_runs(&store)?;
        retire_legacy_runs(&store)?;
        let c = store.conn();
        let count = |sql| c.query_row(sql, [], |r| r.get::<_, i64>(0));
        assert_eq!(
            count("SELECT count(*) FROM agent_run WHERE status='completed'")?,
            1
        );
        assert_eq!(
            count("SELECT count(*) FROM agent_run WHERE status='cancelled'")?,
            2
        );
        assert_eq!(
            count("SELECT count(*) FROM task_intent WHERE status='waiting'")?,
            1
        );
        assert_eq!(
            count("SELECT count(*) FROM message WHERE text LIKE '%看表现%'")?,
            1
        );
        Ok(())
    }
}
