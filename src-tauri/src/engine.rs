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

/// Self-healing counters since launch (shown in 设置 and the stability report).
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub agent_restarts: u32,
    pub adb_reconnects: u32,
}

/// Where things are: in development the repo; in an installed app the bundle's resources
/// (skills, scrcpy-server), the sidecar binary next to the executable, and `.env` in the
/// user's data directory (so it survives updates).
#[derive(Debug, Clone)]
pub struct Paths {
    pub skills: PathBuf,
    pub env: PathBuf,
    /// `bun agent/src/main.ts` in development, or the compiled `loop-agent` binary.
    pub agent: (PathBuf, Vec<String>),
}

impl Paths {
    pub fn resolve(resource_dir: Option<PathBuf>, data_dir: PathBuf) -> Paths {
        let repo = repo_dir();
        let dev = repo.join("agent/src/main.ts").is_file() && repo.join("skills").is_dir();
        let env = std::env::var("LOOP_ENV").map(PathBuf::from).unwrap_or_else(|_| {
            if dev && repo.join(".env").is_file() { repo.join(".env") } else { data_dir.join(".env") }
        });
        if dev {
            let mut args = vec![];
            if env.is_file() {
                args.push(format!("--env-file={}", env.display()));
            }
            args.push(repo.join("agent/src/main.ts").to_string_lossy().into_owned());
            return Paths { skills: repo.join("skills"), env, agent: (which_bun(), args) };
        }
        let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(PathBuf::from)).unwrap_or_default();
        let bin = exe_dir.join(if cfg!(windows) { "loop-agent.exe" } else { "loop-agent" });
        let skills = resource_dir.map(|r| r.join("skills")).filter(|p| p.is_dir()).unwrap_or_else(|| repo.join("skills"));
        Paths { skills, env, agent: (bin, vec![]) }
    }
}

pub struct Engine {
    /// SSH tunnels to cloud phones (vmaos), one per phone, kept adb-connected.
    pub tunnels: Arc<loop_device::vmaos::Tunnels>,
    pub health: Mutex<Health>,
    pub store: Arc<Store>,
    pub orch: Arc<Orchestrator<AgentSlot>>,
    pub agent: Arc<AgentSlot>,
    pub stop: Arc<AtomicBool>,
    pub paths: Paths,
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
    pub fn start(store: Arc<Store>, mirrors: Arc<SessionManager>, paths: Paths) -> Arc<Engine> {
        log::info!("skills {} · env {} · agent {}", paths.skills.display(), paths.env.display(), paths.agent.0.display());
        let m = mirrors.clone();
        let phones: PhoneFactory = Arc::new(move |endpoint: &str| {
            let serial = endpoint.split_once(':').map(|(_, s)| s).unwrap_or(endpoint);
            Box::new(Device::new(serial, m.clone())) as Box<dyn Phone>
        });
        let agent = Arc::new(AgentSlot::default());
        let cfg = Config { skills_dir: paths.skills.clone(), runs_dir: None, ..Default::default() };
        let orch = Orchestrator::new(store.clone(), agent.clone(), phones, cfg);
        let stop = Arc::new(AtomicBool::new(false));
        let engine = Arc::new(Engine { tunnels: Arc::default(), health: Mutex::default(), store, orch: orch.clone(), agent, stop: stop.clone(), paths });
        tauri::async_runtime::spawn(async move {
            if let Err(e) = orch.serve(stop).await {
                log::error!("orchestrator stopped: {e:#}");
            }
        });
        // Watchdog: restart the model process if it dies; reconnect remote phones that dropped.
        let e = engine.clone();
        tauri::async_runtime::spawn(async move {
            e.restart_agent().await;
            let mut backoff = 5u64;
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(backoff)).await;
                if e.stop.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
                let dead = e.agent.get().map(|a| a.is_dead()).unwrap_or(true);
                if dead {
                    log::warn!("model process is down, restarting");
                    e.restart_agent().await;
                    e.health.lock().unwrap().agent_restarts += 1;
                    backoff = (backoff * 2).min(120);
                } else {
                    backoff = 5;
                }
                e.reconnect_phones().await;
                e.ensure_cloud_phones().await;
            }
        });
        engine
    }

    /// vmaos OpenAPI client from `.env` (LOOP_VMAOS_AK / LOOP_VMAOS_SK), if configured.
    pub fn vmaos(&self) -> anyhow::Result<loop_device::vmaos::Client> {
        let env = read_env_file(&self.paths.env);
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()).or_else(|| std::env::var(k).ok()).filter(|v| !v.is_empty());
        let (Some(ak), Some(sk)) = (get("LOOP_VMAOS_AK"), get("LOOP_VMAOS_SK")) else {
            anyhow::bail!("还没填云机的 AK / SK（设置 → 云机）");
        };
        loop_device::vmaos::Client::new(loop_device::vmaos::Credentials {
            access_key: ak,
            secret_key: sk,
            base_url: get("LOOP_VMAOS_URL").unwrap_or_else(|| loop_device::vmaos::BASE_URL.into()),
        })
    }

    /// Bring every cloud phone's tunnel up (or back up) and point its phone row at the
    /// current adb serial `127.0.0.1:<port>`.
    pub async fn ensure_cloud_phones(&self) {
        let rows: Vec<(String, String)> = loop_core::view::cloud_phones(&self.store).unwrap_or_default();
        if rows.is_empty() {
            return;
        }
        let Ok(client) = self.vmaos() else { return };
        for (phone_id, code) in rows {
            match self.tunnels.ensure(&client, &code).await {
                Ok(serial) => {
                    let _ = loop_core::view::set_phone_serial(&self.store, &phone_id, &serial);
                }
                Err(e) => log::warn!("cloud phone {code}: {e:#}"),
            }
        }
    }

    /// `adb connect` every network phone that is not online (WiFi / cloud phones drop).
    pub async fn reconnect_phones(&self) {
        let online: Vec<String> = match loop_device::adb::list_devices().await {
            Ok(d) => d.into_iter().filter(|x| x.state == "device").map(|x| x.serial).collect(),
            Err(_) => return,
        };
        let want: Vec<String> = loop_core::view::phones(&self.store).map(|ps| ps.into_iter().map(|p| p.serial).collect()).unwrap_or_default();
        for serial in want.into_iter().filter(|s| s.contains(':') && !online.contains(s)) {
            match loop_device::adb::connect(&serial).await {
                Ok(_) => {
                    log::info!("reconnected {serial}");
                    self.health.lock().unwrap().adb_reconnects += 1;
                }
                Err(e) => log::debug!("reconnect {serial}: {e:#}"),
            }
        }
    }

    /// Start (or restart) the model process. The compiled binary reads `.env` itself only via
    /// environment, so in an installed app the file's variables are passed in.
    pub async fn restart_agent(&self) {
        let (prog, args) = self.paths.agent.clone();
        if !prog.is_file() && prog.components().count() > 1 {
            log::warn!("agent not found at {}", prog.display());
            return;
        }
        let envs = if args.iter().any(|a| a.starts_with("--env-file=")) { vec![] } else { read_env_file(&self.paths.env) };
        match Sidecar::spawn(prog, args, envs).await {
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

/// `KEY=value` lines (comments and blank lines skipped; quotes trimmed).
pub fn read_env_file(p: &std::path::Path) -> Vec<(String, String)> {
    std::fs::read_to_string(p)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let l = l.trim();
            if l.is_empty() || l.starts_with('#') {
                return None;
            }
            let (k, v) = l.split_once('=')?;
            let v = v.split(" #").next().unwrap_or(v).trim().trim_matches('"').trim_matches('\'');
            Some((k.trim().to_string(), v.to_string()))
        })
        .collect()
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
