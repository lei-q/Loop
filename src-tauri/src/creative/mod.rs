//! Desktop-only Feishu inbox. The mobile RPC dispatcher never receives app credentials.
mod history;
mod messages;
mod preview;
mod registration;
mod socket;

use crate::{bus::EventBus, core_worker::Gateway};
use anyhow::{Result, ensure};
use loop_core::ipc::Command;
use loop_core::{Store, creative::Idea};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Default, Serialize, Deserialize)]
struct Config {
    app: String,
    secret: String,
    #[serde(default)]
    history: bool,
    #[serde(default)]
    chat: String,
    #[serde(default)]
    since: i64,
    #[serde(default)]
    cursor: i64,
    #[serde(default)]
    owner: String,
}

#[derive(Default)]
struct State {
    config: Config,
    code: String,
    expires: i64,
    connected: bool,
    error: String,
    warning: String,
    cancel: CancellationToken,
    scan: registration::Scan,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl State {
    fn offer(&mut self) {
        self.code = format!("LOOP-{:08}", rand::random_range(0..100_000_000u32));
        self.expires = now() + 600_000;
    }
    fn status(&self) -> Value {
        json!({"app":self.config.app, "history":self.config.history, "connected":self.connected,
            "bound":!self.config.chat.is_empty(), "error":self.error,"warning":self.warning,
            "authorized":!self.config.owner.is_empty(), "scan":self.scan,
            "code":if self.expires>now() && self.config.chat.is_empty() && self.config.owner.is_empty(){&self.code}else{""}})
    }
}

#[derive(Clone)]
pub struct Inbox {
    path: PathBuf,
    core: Gateway,
    store: Arc<Store>,
    bus: EventBus,
    state: Arc<Mutex<State>>,
}

impl Inbox {
    pub fn start(path: PathBuf, core: Gateway, store: Arc<Store>, bus: EventBus) -> Self {
        let inbox = Self {
            path,
            core,
            store,
            bus,
            state: Default::default(),
        };
        {
            let mut s = inbox.lock();
            if inbox.path.exists() {
                match std::fs::read(&inbox.path)
                    .ok()
                    .and_then(|b| serde_json::from_slice::<Config>(&b).ok())
                {
                    Some(c) => inbox.activate(&mut s, c),
                    None => s.error = "无法读取飞书配置，请重新连接".into(),
                }
            }
        }
        tauri::async_runtime::spawn(preview::worker(
            inbox.store.clone(),
            inbox.bus.clone(),
            inbox.core.clone(),
        ));
        inbox
    }
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn persist(&self, c: &Config) -> Result<()> {
        use std::io::Write;
        let tmp = self.path.with_added_extension("tmp");
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).truncate(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(&serde_json::to_vec(c)?)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(tmp, &self.path)?;
        Ok(())
    }

    fn activate(&self, s: &mut State, config: Config) {
        s.cancel.cancel();
        s.scan.cancel.cancel();
        *s = State {
            config,
            ..Default::default()
        };
        if s.config.chat.is_empty() && s.config.owner.is_empty() {
            s.offer()
        }
        let cancel = s.cancel.clone();
        let inbox = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::select! {
                _=cancel.cancelled()=>{},
                _=inbox.run(&cancel)=>{},
            }
        });
    }
    async fn run(&self, cancel: &CancellationToken) {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = match reqwest::Client::builder()
            .timeout(Duration::from_secs(18))
            .redirect(reqwest::redirect::Policy::none())
            .build()
        {
            Ok(c) => c,
            Err(_) => {
                let mut s = self.lock();
                if !cancel.is_cancelled() {
                    s.error = "无法启动飞书连接".into()
                }
                return;
            }
        };
        let mut retry = 3;
        loop {
            let config = self.lock().config.clone();
            let result = socket::connect(self, &client, &config, cancel).await;
            {
                let mut s = self.lock();
                if cancel.is_cancelled() {
                    return;
                }
                if s.connected {
                    retry = 3
                }
                s.connected = false;
                s.error = if result.is_err() {
                    "连接失败，请检查网络和应用凭证，正在重试"
                } else {
                    "连接中断，正在重试"
                }
                .into();
            }
            tokio::time::sleep(Duration::from_secs(retry)).await;
            retry = (retry * 2).min(60);
        }
    }

    fn configure(&self, action: &str, app: &str, secret: &str, history: bool) -> Result<Value> {
        let mut s = self.lock();
        match action {
            "status" => {}
            "scan" => self.begin_scan(&mut s, history),
            "cancelScan" => {
                s.scan.cancel.cancel();
                s.scan = registration::Scan::default();
            }
            "connect" => {
                let app = app.trim();
                ensure!(
                    app.starts_with("cli_")
                        && app.len() > 4
                        && app.len() < 128
                        && app.bytes().all(|x| x.is_ascii_alphanumeric() || x == b'_'),
                    "请填写飞书自建应用的 App ID"
                );
                let mut c = if app == s.config.app {
                    s.config.clone()
                } else {
                    Config::default()
                };
                c.app = app.into();
                if !secret.trim().is_empty() {
                    c.secret = secret.trim().into()
                }
                ensure!(!c.secret.is_empty(), "请填写 App Secret");
                c.history = history;
                self.persist(&c)
                    .map_err(|_| anyhow::anyhow!("无法保存飞书配置"))?;
                self.activate(&mut s, c);
            }
            "offer" => {
                ensure!(
                    !s.config.app.is_empty() && s.config.chat.is_empty(),
                    "请先连接未绑定的机器人"
                );
                s.offer()
            }
            "disconnect" => {
                if self.path.exists() {
                    std::fs::remove_file(&self.path)?
                }
                s.cancel.cancel();
                s.scan.cancel.cancel();
                *s = State::default();
            }
            _ => anyhow::bail!("未知操作"),
        }
        Ok(s.status())
    }
}

#[tauri::command]
pub fn creative_feishu(
    inbox: tauri::State<'_, Inbox>,
    action: String,
    app: Option<String>,
    secret: Option<String>,
    history: Option<bool>,
) -> Result<Value, String> {
    inbox
        .configure(
            &action,
            &app.unwrap_or_default(),
            &secret.unwrap_or_default(),
            history.unwrap_or_default(),
        )
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn creative_items(
    inbox: tauri::State<'_, Inbox>,
    action: String,
    id: Option<i64>,
    value: Option<String>,
) -> Result<Vec<Idea>, String> {
    let value = value.unwrap_or_default();
    let store = &inbox.store;
    match action.as_str() {
        "list" => {}
        "add" => {
            let (urls, note) = messages::split(&value);
            inbox
                .core
                .call::<bool>(Command::SaveIdea {
                    key: None,
                    at: now(),
                    links: urls,
                    note,
                })
                .await?;
        }
        _ => {
            inbox
                .core
                .call::<()>(Command::ChangeIdea {
                    id: id.ok_or("缺少创意编号")?,
                    action,
                    value: value.trim().to_owned(),
                })
                .await?
        }
    }
    store.ideas().map_err(|e| e.to_string())
}
