//! Desktop-only Feishu inbox. The mobile RPC dispatcher never receives app credentials.
mod attachments;
mod cache;
pub use attachments::*;
mod history;
mod translate;
pub mod videos;
use cache::Cache;
mod inboxes;
pub use inboxes::Inboxes;
mod messages;
pub(crate) mod preview;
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

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Brand {
    #[default]
    Feishu,
    Lark,
}

impl Brand {
    fn api(self) -> &'static str {
        match self {
            Self::Feishu => "https://open.feishu.cn",
            Self::Lark => "https://open.larksuite.com",
        }
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Config {
    #[serde(default)]
    brand: Brand,
    #[serde(default)]
    label: String,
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
        json!({"app":self.config.app, "brand":self.config.brand, "label":self.config.label, "history":self.config.history, "connected":self.connected,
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
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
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
            "connect" | "connectLark" => {
                let app = app.trim();
                ensure!(
                    app.starts_with("cli_")
                        && app.len() > 4
                        && app.len() < 128
                        && app.bytes().all(|x| x.is_ascii_alphanumeric() || x == b'_'),
                    "请填写自建应用的 App ID"
                );
                ensure!(
                    s.config.app.is_empty() || s.config.app == app,
                    "更换机器人请使用「添加机器人」"
                );
                let mut c = s.config.clone();
                let brand = if action == "connectLark" {
                    Brand::Lark
                } else {
                    Brand::Feishu
                };
                ensure!(
                    c.app.is_empty() || c.brand == brand,
                    "当前机器人所属平台不匹配，请重新选择"
                );
                c.brand = brand;
                c.app = app.into();
                if !secret.trim().is_empty() {
                    c.secret = secret.trim().into()
                }
                ensure!(!c.secret.is_empty(), "请填写 App Secret");
                c.history = history;
                self.save_config(&c, s.config.app.is_empty())
                    .map_err(anyhow::Error::msg)?;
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
                self.remove_config(&s.config.app)?;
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
    inbox: tauri::State<'_, Inboxes>,
    action: String,
    bot: Option<String>,
    app: Option<String>,
    secret: Option<String>,
    history: Option<bool>,
    label: Option<String>,
) -> Result<Value, String> {
    inbox
        .configure(
            &action,
            bot.as_deref(),
            app.as_deref().unwrap_or_default(),
            secret.as_deref().unwrap_or_default(),
            history.unwrap_or_default(),
            label.as_deref().unwrap_or_default(),
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn creative_read(
    inbox: tauri::State<'_, Inboxes>,
    id: i64,
    index: usize,
    refresh: Option<bool>,
) -> Result<Value, String> {
    let (url, _) = inbox
        .shared
        .store
        .idea_link(id, index)
        .map_err(|_| "找不到这条创意的链接")?;
    preview::read(&inbox.cache, id, &url, refresh.unwrap_or(false))
        .await
        .ok_or_else(|| "暂时无法读取公开正文".into())
}

#[tauri::command]
pub async fn creative_photo(
    inbox: tauri::State<'_, Inboxes>,
    id: i64,
    index: usize,
    slot: usize,
) -> Result<String, String> {
    let (url, _) = inbox
        .shared
        .store
        .idea_link(id, index)
        .map_err(|_| "找不到这条创意的链接")?;
    preview::picture(&inbox.cache, id, &url, slot)
        .await
        .ok_or_else(|| "图片暂时无法加载".into())
}

#[tauri::command]
pub async fn creative_translate(
    inbox: tauri::State<'_, Inboxes>,
    state: tauri::State<'_, crate::commands::AppState>,
    id: i64,
    parts: Vec<String>,
) -> Result<Vec<String>, String> {
    inbox
        .shared
        .store
        .idea_link(id, 0)
        .map_err(|_| "找不到这条创意")?;
    translate::run(&state, &inbox.cache, id, parts)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn creative_items(
    videos: tauri::State<'_, videos::Queue>,
    inbox: tauri::State<'_, Inboxes>,
    action: String,
    id: Option<i64>,
    value: Option<String>,
) -> Result<Vec<Idea>, String> {
    let value = value.unwrap_or_default();
    let cache = &inbox.cache;
    let inbox = &inbox.shared;
    let store = &inbox.store;
    match action.as_str() {
        "list" => return store.ideas_for(id).map_err(|e| e.to_string()),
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
            let remove = action == "remove";
            inbox
                .core
                .call::<()>(Command::ChangeIdea {
                    id: id.ok_or("缺少创意编号")?,
                    action,
                    value: value.trim().to_owned(),
                })
                .await?;
            if remove {
                cache.remove(id.unwrap());
                videos.remove(id.unwrap()).map_err(|e| e.to_string())?;
            }
        }
    }
    store.ideas().map_err(|e| e.to_string())
}
