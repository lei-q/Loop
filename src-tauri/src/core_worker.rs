//! Supervise the independent Rust core and multiplex requests on its private pipes.
use crate::{bus::EventBus, engine::Paths};
use anyhow::{Context, Result};
use loop_core::{ipc::Command, worker::FLAG};
use loop_protocol::core::{Request, Response};
use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
};

type Reply = oneshot::Sender<Result<serde_json::Value, String>>;
struct Call {
    command: Command,
    reply: Reply,
}
#[derive(Clone)]
pub struct Gateway(mpsc::Sender<Call>);

impl Gateway {
    #[cfg(test)]
    pub fn in_process(store: Arc<loop_core::Store>) -> Self {
        let (send, mut calls) = mpsc::channel::<Call>(16);
        tokio::spawn(async move {
            while let Some(call) = calls.recv().await {
                let result = call.command.execute(&store, std::path::Path::new("skills"));
                let _ = call.reply.send(result.map_err(|error| error.to_string()));
            }
        });
        Self(send)
    }

    pub async fn call<T: serde::de::DeserializeOwned>(
        &self,
        command: Command,
    ) -> Result<T, String> {
        let (reply, result) = oneshot::channel();
        self.0
            .try_send(Call { command, reply })
            .map_err(|_| "核心进程繁忙或已关闭")?;
        let response = tokio::time::timeout(Duration::from_secs(30), result)
            .await
            .map_err(|_| "核心进程响应超时，请刷新核对执行状态")?
            .map_err(|_| "核心进程已重启，请刷新核对执行状态")??;
        serde_json::from_value(response).map_err(|error| error.to_string())
    }
}

impl crate::engine::Engine {
    pub async fn request<T: serde::de::DeserializeOwned>(
        &self,
        command: Command,
    ) -> Result<T, String> {
        self.core
            .as_ref()
            .ok_or("核心进程尚未启动")?
            .call(command)
            .await
    }
}

async fn connect(
    cmd: &mut tokio::process::Command,
    calls: &mut mpsc::Receiver<Call>,
    bus: &EventBus,
    stop: &AtomicBool,
) -> Result<()> {
    let mut child = cmd.spawn()?;
    let mut stdin = child.stdin.take().context("核心进程输入不可用")?;
    let mut lines = BufReader::new(child.stdout.take().context("核心进程输出不可用")?).lines();
    let ready = tokio::time::timeout(Duration::from_secs(20), lines.next_line()).await??;
    anyhow::ensure!(ready.as_deref() == Some("ready"), "核心进程未就绪");
    let mut pending: HashMap<u64, Reply> = HashMap::new();
    let mut id = 0;
    // Keep reading replies while a large request fills the OS pipe. The worker
    // may be waiting for stdout to drain before it can read the next request.
    let mut bytes = Vec::new();
    let mut written = 0;
    let mut deadline = tokio::time::Instant::now();
    let mut check = tokio::time::interval(Duration::from_secs(1));
    loop {
        tokio::select! {
            _ = check.tick() => {
                if stop.load(Ordering::SeqCst) {break;}
                pending.retain(|_,reply|!reply.is_closed());
            }
            call = calls.recv(), if pending.len() < 32 && written == bytes.len() => {
                let Some(call)=call else {break};
                if call.reply.is_closed() {continue;}
                id+=1;
                bytes = serde_json::to_vec(&Request { id, command: call.command })?;
                bytes.push(b'\n');
                pending.insert(id,call.reply);
                written = 0;
                deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            }
            result = stdin.write(&bytes[written..]), if written < bytes.len() => {
                let n = result?;
                anyhow::ensure!(n > 0, "核心进程输入已关闭");
                written += n;
            }
            _ = tokio::time::sleep_until(deadline), if written < bytes.len() => {
                anyhow::bail!("核心进程写入超时");
            }
            line = lines.next_line() => {
                let Some(line)=line? else {break};
                if line=="changed" {bus.emit("changed",serde_json::json!([]));continue;}
                let response:Response=serde_json::from_str(&line)?;
                if let Some(reply)=pending.remove(&response.id) {let _=reply.send(response.result);}
            }
        }
    }
    drop(pending);
    drop(stdin);
    let status = child.wait().await?;
    anyhow::ensure!(status.success(), "核心进程退出 {status}");
    Ok(())
}

pub fn supervise(db: PathBuf, paths: &Paths, bus: EventBus, stop: Arc<AtomicBool>) -> Gateway {
    let (send, mut calls) = mpsc::channel(64);
    let (program, args) = paths.agent.clone();
    let settings = paths.settings.clone();
    let skills = paths.skills.clone();
    let user_skills = paths.runs.with_file_name("skills");
    tauri::async_runtime::spawn(async move {
        let mut delay = 1;
        while !stop.load(Ordering::SeqCst) && !calls.is_closed() {
            let start = std::time::Instant::now();
            let result: Result<()> = async {
                let mut cmd = tokio::process::Command::new(std::env::current_exe()?);
                #[cfg(windows)]
                cmd.creation_flags(0x08000000);
                cmd.arg(FLAG)
                    .arg(&db)
                    .arg(&program)
                    .args(&args)
                    .env("LOOP_SETTINGS", &settings)
                    .env("LOOP_SKILLS_DIR", &skills)
                    .env("LOOP_USER_SKILLS_DIR", &user_skills)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .kill_on_drop(true);
                connect(&mut cmd, &mut calls, &bus, &stop).await
            }
            .await;
            if let Err(error) = result {
                log::warn!("核心进程：{error:#}");
            }
            if start.elapsed() > Duration::from_secs(30) {
                delay = 1;
            }
            tokio::time::sleep(Duration::from_secs(delay)).await;
            delay = (delay * 2).min(30);
        }
    });
    Gateway(send)
}
