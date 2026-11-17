//! The Loop engine inside the desktop app: store, orchestrator and model process, started at
//! launch and kept running while the window is open (closing the window hides it to the tray
//! in a later step; for now the engine stops with the app).

use loop_core::Store;
use loop_core::agent::{Agent, LocateRequest, LocateResult, NoAgent, sidecar::Sidecar};
use loop_core::orchestrator::{Config, Orchestrator, PhoneFactory};
use loop_core::phone::{BoxFut, Phone};
use loop_device::device::Device;
use loop_device::scrcpy::SessionManager;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

/// Model process that can be (re)started after the user edits settings.
#[derive(Default)]
pub struct AgentSlot(Mutex<Option<Arc<Sidecar>>>);

impl AgentSlot {
    pub fn set(&self, s: Option<Arc<Sidecar>>) {
        *self.0.lock().unwrap() = s;
    }
    pub fn get(&self) -> Option<Arc<Sidecar>> {
        self.0.lock().unwrap().clone()
    }
}

impl Agent for AgentSlot {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, anyhow::Result<LocateResult>> {
        match self.get() {
            Some(s) => Box::pin(async move { Agent::locate(&s, req).await }),
            None => NoAgent.locate(req),
        }
    }
    fn call<'a>(&'a self, method: &'a str, params: serde_json::Value) -> BoxFut<'a, anyhow::Result<serde_json::Value>> {
        match self.get() {
            Some(s) => Box::pin(async move { Agent::call(&s, method, params).await }),
            None => Box::pin(async move { anyhow::bail!("模型还没配置：在「设置」里填写模型 Key") }),
        }
    }
}

pub struct Engine {
    pub store: Arc<Store>,
    pub orch: Arc<Orchestrator<AgentSlot>>,
    pub agent: Arc<AgentSlot>,
    pub stop: Arc<AtomicBool>,
    pub repo: PathBuf,
}

/// Where the repo (skills/, agent/, .env) is: `LOOP_HOME`, or found by walking up from the
/// executable (development builds live in <repo>/target/debug).
pub fn repo_dir() -> PathBuf {
    if let Ok(p) = std::env::var("LOOP_HOME") {
        return PathBuf::from(p);
    }
    let mut dir = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from)).unwrap_or_default();
    for _ in 0..6 {
        if dir.join("skills").is_dir() && dir.join("agent").is_dir() {
            return dir;
        }
        if !dir.pop() {
            break;
        }
    }
    std::env::current_dir().unwrap_or_default()
}

impl Engine {
    pub fn start(store: Arc<Store>, mirrors: Arc<SessionManager>) -> Arc<Engine> {
        let repo = repo_dir();
        let m = mirrors.clone();
        let phones: PhoneFactory = Arc::new(move |endpoint: &str| {
            let serial = endpoint.split_once(':').map(|(_, s)| s).unwrap_or(endpoint);
            Box::new(Device::new(serial, m.clone())) as Box<dyn Phone>
        });
        let agent = Arc::new(AgentSlot::default());
        let cfg = Config { skills_dir: repo.join("skills"), runs_dir: None, ..Default::default() };
        let orch = Orchestrator::new(store.clone(), agent.clone(), phones, cfg);
        let stop = Arc::new(AtomicBool::new(false));
        let engine = Arc::new(Engine { store, orch: orch.clone(), agent, stop: stop.clone(), repo });
        tauri::async_runtime::spawn(async move {
            if let Err(e) = orch.serve(stop).await {
                log::error!("orchestrator stopped: {e:#}");
            }
        });
        let e = engine.clone();
        tauri::async_runtime::spawn(async move {
            e.restart_agent().await;
        });
        engine
    }

    /// Start (or restart) `bun --env-file=.env agent/src/main.ts` from the repo.
    pub async fn restart_agent(&self) {
        let bun = which_bun();
        let env = self.repo.join(".env");
        let main = self.repo.join("agent/src/main.ts");
        if !main.is_file() {
            log::warn!("agent not found at {}", main.display());
            return;
        }
        let mut args = vec![];
        if env.is_file() {
            args.push(format!("--env-file={}", env.display()));
        }
        args.push(main.to_string_lossy().into_owned());
        match Sidecar::spawn(bun, args, vec![]).await {
            Ok(s) => {
                log::info!("model process started");
                self.agent.set(Some(s));
            }
            Err(e) => {
                log::warn!("model process not started: {e:#}");
                self.agent.set(None);
            }
        }
    }
}

fn which_bun() -> PathBuf {
    if let Ok(p) = std::env::var("LOOP_BUN") {
        return p.into();
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    for c in [home.join(".bun/bin/bun"), "/opt/homebrew/bin/bun".into(), "/usr/local/bin/bun".into()] {
        if c.is_file() {
            return c;
        }
    }
    "bun".into()
}
