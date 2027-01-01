//! Desktop executor and interactive Agent bridge. The tray keeps device sessions alive.
//! The supervised Core process owns scheduling and account reviews.

use loop_core::Store;
use loop_core::agent::{Agent, LocateRequest, LocateResult, NoAgent, sidecar::Sidecar};
use loop_core::orchestrator::{Config, Orchestrator, PhoneFactory};
use loop_core::phone::{BoxFut, Phone};
use loop_device::device::Device;
use loop_device::scrcpy::SessionManager;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

/// Model process that can be (re)started after the user edits settings. Every model call
/// goes through here, so the budgets (账单与用量) are checked here.
pub struct AgentSlot {
    pub(crate) alma: crate::alma::Harness,
    pub(crate) web_host: std::sync::OnceLock<std::sync::Weak<crate::commands::AppState>>,
    inner: Mutex<Option<Arc<Sidecar>>>,
    gateway: Option<crate::core_worker::Gateway>,
    store: Arc<Store>,
    /// When a model call was last refused for lack of Loop 官方 credits (ms; 0 = not since).
    credits_out: std::sync::atomic::AtomicI64,
    /// When the gateway last refused the model key (401): the account fetches its key again.
    key_refused: std::sync::atomic::AtomicI64,
    /// A call found the model process dead: wake the watchdog to restart it now.
    wake: tokio::sync::Notify,
}

/// China time for budget days and months.
pub use loop_core::billing::BUDGET_TZ_MIN;

/// Requests that make a model call (and so spend).
const SPENDING: &[&str] = &[
    "computer_task_start",
    "sma_text",
    "phone_decision",
    "triage",
    "reply",
    "business_draft",
    "reference_extract",
    "caption",
    "broadcast_rewrite",
    "chat",
    "explore_step",
    "skill_step",
    "errand_step",
    "errand_skill",
    "errand_verify",
    "errand_progress",
    "errand_lessons",
    "errand_playbook",
    "aliases",
    "extract",
    "classify_sensitive",
    "summary",
    "dream",
];

impl AgentSlot {
    pub fn new(store: Arc<Store>) -> AgentSlot {
        AgentSlot {
            alma: Default::default(),
            web_host: Default::default(),
            inner: Mutex::new(None),
            gateway: None,
            store,
            credits_out: Default::default(),
            key_refused: Default::default(),
            wake: tokio::sync::Notify::new(),
        }
    }
    pub(crate) async fn check_budget(&self, account: Option<&str>) -> anyhow::Result<()> {
        if let Some(gateway) = &self.gateway {
            return gateway
                .call(loop_core::ipc::Command::CheckBudget {
                    account: account.map(str::to_owned),
                })
                .await
                .map_err(anyhow::Error::msg);
        }
        loop_core::billing::check(&self.store, account, BUDGET_TZ_MIN)
    }

    pub(crate) async fn sma_text(
        &self,
        account: &str,
        run_id: &str,
        prompt: String,
    ) -> anyhow::Result<String> {
        let start = std::time::Instant::now();
        let result = self
            .call(
                "sma_text",
                serde_json::json!({"accountId":account,"prompt":prompt,"capability":"sma_text"}),
            )
            .await?;
        let usage = serde_json::from_value(result["usage"].clone())?;
        loop_core::runlog::record_call(
            &self.store,
            Some(account),
            Some(run_id),
            None,
            "sma_text",
            result["model"].as_str().unwrap_or_default(),
            Some(&usage),
            result["costCny"].as_f64().unwrap_or_default(),
            start.elapsed().as_millis() as u64,
        )?;
        Ok(result["text"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("SMA 文本模型结果为空"))?
            .to_owned())
    }
    pub fn credits_out_at(&self) -> i64 {
        self.credits_out.load(std::sync::atomic::Ordering::Relaxed)
    }
    pub fn clear_credits_out(&self) {
        self.credits_out
            .store(0, std::sync::atomic::Ordering::Relaxed);
    }
    pub fn key_refused_at(&self) -> i64 {
        self.key_refused.load(std::sync::atomic::Ordering::Relaxed)
    }
    pub fn clear_key_refused(&self) {
        self.key_refused
            .store(0, std::sync::atomic::Ordering::Relaxed);
    }
    pub(crate) fn note<T>(&self, r: &anyhow::Result<T>) {
        if let Err(e) = r {
            let m = format!("{e:#}");
            if crate::account::is_out_of_credits(&m) {
                self.credits_out.store(
                    loop_core::runlog::now_ms(),
                    std::sync::atomic::Ordering::Relaxed,
                );
            }
            if crate::account::is_key_refused(&m) {
                self.key_refused.store(
                    loop_core::runlog::now_ms(),
                    std::sync::atomic::Ordering::Relaxed,
                );
            }
        }
    }
    pub fn set(&self, s: Option<Arc<Sidecar>>) {
        *self.inner.lock().unwrap() = s;
    }
    pub fn get(&self) -> Option<Arc<Sidecar>> {
        self.inner.lock().unwrap().clone()
    }
    /// The running model process. When it has just died, ask the watchdog to restart it and
    /// wait up to 10 s, so a skill step doesn't fail with "agent process is not running" only
    /// because it came during the restart. `None` when it never started (no binary / no bun).
    async fn ready(&self) -> Option<Arc<Sidecar>> {
        let s = self.get()?;
        if !s.is_dead() {
            return Some(s);
        }
        self.wake.notify_one();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while std::time::Instant::now() < deadline {
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            match self.get() {
                Some(s) if !s.is_dead() => return Some(s),
                None => return None,
                _ => {}
            }
        }
        self.get()
    }
}

impl Agent for AgentSlot {
    fn locate<'a>(&'a self, req: &'a LocateRequest) -> BoxFut<'a, anyhow::Result<LocateResult>> {
        Box::pin(async move {
            self.check_budget(req.account_id.as_deref()).await?;
            match self.ready().await {
                Some(s) => {
                    let r = Agent::locate(&s, req).await;
                    self.note(&r);
                    r
                }
                None => NoAgent.locate(req).await,
            }
        })
    }
    fn call<'a>(
        &'a self,
        method: &'a str,
        params: serde_json::Value,
    ) -> BoxFut<'a, anyhow::Result<serde_json::Value>> {
        Box::pin(async move {
            if SPENDING.contains(&method) {
                self.check_budget(params["accountId"].as_str()).await?;
            }
            match self.ready().await {
                Some(s) => {
                    let r = Agent::call(&s, method, params).await;
                    self.note(&r);
                    r
                }
                None => anyhow::bail!("模型还没配置：在「设置」里填写模型 Key"),
            }
        })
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
/// (skills, scrcpy-server) and the sidecar binary next to the executable. Settings (models,
/// keys, cloud-phone AK/SK, adb) live in `~/.loop/settings.json`, outside the app so they
/// survive updates and reinstalls.
#[derive(Debug, Clone)]
pub struct Paths {
    pub skills: PathBuf,
    pub settings: PathBuf,
    /// Step screenshots of runs (failures, self-healing, vision): `<runs>/<run_id>/<seq>.png`.
    pub runs: PathBuf,
    /// `bun agent/src/main.ts` in development, or the compiled `loop-agent` binary.
    pub agent: (PathBuf, Vec<String>),
}

impl Paths {
    pub fn resolve(resource_dir: Option<PathBuf>, data_dir: PathBuf) -> Paths {
        let repo = repo_dir();
        let dev = repo.join("agent/src/main.ts").is_file() && repo.join("skills").is_dir();
        let runs = data_dir.join("runs");
        let settings = loop_core::settings::path();
        // First run with settings.json: bring over what the old .env files had (the app's
        // data directory, and the repo's in development). They are not read after that.
        let mut old_env = vec![];
        if dev {
            old_env.push(repo.join(".env"));
        }
        old_env.push(data_dir.join(".env"));
        if let Ok(p) = std::env::var("LOOP_ENV") {
            old_env.push(PathBuf::from(p));
        }
        match loop_core::settings::load_or_migrate(&settings, &old_env) {
            Ok(s) => {
                if !s.adb.path.is_empty() {
                    loop_device::adb::set_adb_path(Some(PathBuf::from(&s.adb.path)));
                }
            }
            Err(e) => log::warn!("settings: {e:#}"),
        }
        if dev {
            let args = vec![
                repo.join("agent/src/main.ts")
                    .to_string_lossy()
                    .into_owned(),
            ];
            return Paths {
                skills: repo.join("skills"),
                settings,
                runs,
                agent: (which_bun(), args),
            };
        }
        let exe_dir = std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(PathBuf::from))
            .unwrap_or_default();
        let bin = exe_dir.join(if cfg!(windows) {
            "loop-agent.exe"
        } else {
            "loop-agent"
        });
        let skills = resource_dir
            .map(|r| r.join("skills"))
            .filter(|p| p.is_dir())
            .unwrap_or_else(|| repo.join("skills"));
        Paths {
            skills,
            settings,
            runs,
            agent: (bin, vec![]),
        }
    }
}

/// Delete run screenshot folders older than `days`, so they don't pile up.
fn prune_runs(dir: &std::path::Path, days: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let max_age = std::time::Duration::from_secs(days * 86_400);
    for e in entries.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > max_age);
        if old && e.path().is_dir() {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

pub struct Engine {
    pub core: Option<crate::core_worker::Gateway>,
    /// SSH tunnels to cloud phones (vmaos), one per phone, kept adb-connected.
    pub tunnels: Arc<loop_device::vmaos::Tunnels>,
    pub health: Mutex<Health>,
    pub store: Arc<Store>,
    pub orch: Arc<Orchestrator<AgentSlot>>,
    pub agent: Arc<AgentSlot>,
    pub stop: Arc<AtomicBool>,
    pub paths: Paths,
    pub mirrors: Arc<SessionManager>,
    /// Everything the UI is told as it happens (`bus.rs`): the window and paired phones both listen.
    pub bus: crate::bus::EventBus,
    /// The answers being written now, for a client that joins mid-answer.
    pub chats: Arc<crate::bus::Chats>,
    /// Who has taken over which phone (`takeover.rs`).
    pub holders: crate::takeover::Holders,
    /// Questions waiting for the user (a tool wants to write or run something), by id.
    pub approvals: Approvals,
    pub computer_questions: Questions,
    /// Loop topics (对话 thread ids) whose Codex computer approvals are allowed for this topic.
    pub computer_threads: Arc<Mutex<std::collections::HashSet<String>>>,
    /// Phones watching a phone's screen, one live view each (`live.rs`).
    pub rtc: Arc<loop_rtc::RtcHost>,
    /// Phone tasks the 对话 registered in a turn and that start when its reply is stored (`phone_tools.rs`).
    pub pending_errands: crate::phone_tools::Pending,
    /// Alma-runtime phone tasks registered by a running turn, per thread, waiting for that turn
    /// to end before their own turn starts.
    pub alma_phone_tasks: std::sync::Mutex<HashMap<String, Vec<String>>>,
    /// What the user attached in each thread, for the tools that put it on a phone (`phone_tools.rs`).
    pub thread_files: crate::phone_tools::ThreadFiles,
    /// Threads with a 对话 turn going now (the user's, or one Loop took by itself after a task ended).
    pub turns: loop_core::wake::Turns,
    /// Tasks that ended while their thread was in a turn: thread → errand ids, woken for together after it.
    pub wake_queue: loop_core::wake::Queue,
}

/// Where the answer goes for each question the model process asked and is waiting on.
type Questions =
    Arc<Mutex<std::collections::HashMap<String, tokio::sync::oneshot::Sender<String>>>>;
pub struct PendingApproval {
    server: String,
    tool: String,
    pub reply: Option<tokio::sync::oneshot::Sender<String>>,
}
pub type Approvals = Arc<Mutex<std::collections::HashMap<String, PendingApproval>>>;

pub fn revoke_approval(
    approvals: &Approvals,
    settings: &std::path::Path,
    server: &str,
    tool: &str,
) -> anyhow::Result<()> {
    // Serialize revocation with consuming a decision, including a reply that
    // has already arrived but has not yet been consumed or remembered.
    let mut pending = approvals.lock().unwrap();
    pending.retain(|_, p| p.server != server || p.tool != tool);
    loop_core::ext_mcp::remove_always(settings, server, tool)?;
    Ok(())
}

/// How long the user has to answer before it counts as a no.
const APPROVAL_WAIT: std::time::Duration = std::time::Duration::from_secs(5 * 60);

/// Where the repo (skills/, agent/) is: `LOOP_HOME`, or found by walking up from the
/// executable (development builds live in <repo>/target/debug).
pub fn repo_dir() -> PathBuf {
    if let Ok(p) = std::env::var("LOOP_HOME") {
        return PathBuf::from(p);
    }
    let mut dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from))
        .unwrap_or_default();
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
    pub async fn start(
        store: Arc<Store>,
        mirrors: Arc<SessionManager>,
        paths: Paths,
        db: PathBuf,
    ) -> anyhow::Result<Arc<Engine>> {
        log::info!(
            "skills {} · settings {} · agent {}",
            paths.skills.display(),
            paths.settings.display(),
            paths.agent.0.display()
        );
        let m = mirrors.clone();
        let mirrors_kept = mirrors.clone();
        let phones: PhoneFactory = Arc::new(move |endpoint: &str| {
            let serial = endpoint.split_once(':').map(|(_, s)| s).unwrap_or(endpoint);
            Box::new(Device::new(serial, m.clone())) as Box<dyn Phone>
        });
        let stop = Arc::new(AtomicBool::new(false));
        let bus = crate::bus::EventBus::new();
        let gateway = crate::core_worker::supervise(db, &paths, bus.clone(), stop.clone());
        let pending: Vec<String> = gateway
            .call(loop_core::ipc::Command::RecoverHost)
            .await
            .map_err(anyhow::Error::msg)?;
        let mut slot = AgentSlot::new(store.clone());
        slot.gateway = Some(gateway.clone());
        let agent = Arc::new(slot);
        prune_runs(&paths.runs, 14);
        let cfg = Config {
            skills_dir: paths.skills.clone(),
            runs_dir: Some(paths.runs.clone()),
            ..Default::default()
        };
        match loop_core::appnotes::recount_once(&store) {
            Ok(Some((changed, back))) => {
                log::info!("app notes recounted: {changed} changed, {back} back in use")
            }
            Ok(None) => {}
            Err(e) => log::warn!("app notes recount: {e:#}"),
        }
        store.conn().execute("INSERT OR IGNORE INTO phone_link(phone_id) SELECT id FROM phone WHERE removed_at IS NULL AND (provider='vmaos' OR endpoint LIKE 'adb:%')",[])?;
        store.conn().execute("UPDATE phone_link SET state='checking',checked_at=0,reason='正在重新核对设备' WHERE mode='auto'",[])?;
        let orch = Orchestrator::new(store.clone(), agent.clone(), phones, cfg);
        let sma_store = store.clone();
        let sma_stop = stop.clone();
        let sma_agent = agent.clone();
        orch.register_mcp(
            "sma",
            loop_core::sma::schedule::resolve,
            Arc::new(move |run| {
                Box::pin(crate::sma::scheduled::browse_with_agent(
                    sma_store.clone(),
                    sma_stop.clone(),
                    run,
                    Some(sma_agent.clone()),
                ))
            }),
        );
        let engine = Arc::new(Engine {
            core: Some(gateway),
            tunnels: Arc::default(),
            health: Mutex::default(),
            store,
            orch: orch.clone(),
            agent,
            stop: stop.clone(),
            paths,
            mirrors: mirrors_kept,
            bus,
            chats: Arc::default(),
            holders: Default::default(),
            approvals: Arc::default(),
            computer_questions: Arc::default(),
            computer_threads: Arc::default(),
            rtc: loop_rtc::RtcHost::new(crate::live::ice_config()),
            pending_errands: Arc::default(),
            alma_phone_tasks: Default::default(),
            thread_files: Arc::default(),
            turns: Default::default(),
            wake_queue: Default::default(),
        });
        for task in pending {
            crate::phone_task_cmds::start_recovered_phone_task(engine.clone(), task);
        }
        // Claim durable chat errands after every startup. The database is the
        // queue, so a lost chat turn or process-local pending map cannot lose work.
        tauri::async_runtime::spawn(async move {
            if let Err(e) = orch.serve_executor(stop).await {
                log::error!("orchestrator stopped: {e:#}");
            }
        });
        // Watchdog: restart the model process if it dies; reconnect remote phones that dropped.
        let e = engine.clone();
        tauri::async_runtime::spawn(async move {
            e.restart_agent().await;
            let mut last_restart = std::time::Instant::now();
            let mut backoff = 5u64;
            loop {
                // A model call that found the process dead wakes us early.
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_secs(backoff)) => {}
                    _ = e.agent.wake.notified() => {}
                }
                if e.stop.load(std::sync::atomic::Ordering::SeqCst) {
                    break;
                }
                let dead = e.agent.get().map(|a| a.is_dead()).unwrap_or(true);
                if dead {
                    log::warn!("model process is down, restarting");
                    // A process that crashes on start must not be restarted in a tight loop.
                    let gap = std::time::Duration::from_secs(3);
                    if last_restart.elapsed() < gap {
                        tokio::time::sleep(gap - last_restart.elapsed()).await;
                    }
                    e.restart_agent().await;
                    last_restart = std::time::Instant::now();
                    e.health.lock().unwrap().agent_restarts += 1;
                    backoff = (backoff * 2).min(120);
                } else {
                    backoff = 5;
                }
            }
        });
        // Model restart backoff should not postpone a cloud tunnel renewal.
        let e = engine.clone();
        tauri::async_runtime::spawn(async move {
            while !e.stop.load(std::sync::atomic::Ordering::SeqCst) {
                e.ensure_cloud_phones().await;
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            }
        });
        // 整理记忆 (Loop's「做梦」): once a day at night, or after a day and a half without one.
        let e = engine.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(120)).await;
            while !e.stop.load(std::sync::atomic::Ordering::SeqCst) {
                if loop_core::dream::due(&e.store, loop_core::runlog::now_ms(), BUDGET_TZ_MIN)
                    .unwrap_or(false)
                {
                    match loop_core::dream::run(&e.store, e.agent.as_ref()).await {
                        Ok((id, st)) => log::info!("memory tidied ({id}): {st:?}"),
                        Err(err) => log::warn!("memory tidy-up: {err:#}"),
                    }
                }
                tokio::time::sleep(std::time::Duration::from_secs(30 * 60)).await;
            }
        });
        // What each phone looks like (battery, storage, apps…) for the 对话 model: every 15 min.
        let e = engine.clone();
        tauri::async_runtime::spawn(async move {
            // Let remote phones reconnect first.
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            while !e.stop.load(std::sync::atomic::Ordering::SeqCst) {
                e.check_phones().await;
                tokio::time::sleep(std::time::Duration::from_secs(15 * 60)).await;
            }
        });
        Ok(engine)
    }

    /// Skills on disk, for checking a phone's app versions against what they were verified on.
    pub fn skill_files(&self) -> Vec<loop_core::skill::Skill> {
        std::fs::read_dir(&self.paths.skills)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|d| d.path().is_dir())
            .flat_map(|d| std::fs::read_dir(d.path()).into_iter().flatten().flatten())
            .filter(|f| f.path().extension().is_some_and(|x| x == "yaml"))
            .map(|f| f.path())
            .chain(loop_core::skill::prompt_files(&self.paths.skills))
            .filter_map(|file| loop_core::skill::Skill::load(&file).ok())
            .collect()
    }

    /// Check one phone now (system, battery, storage, network; the app list once a day) and keep
    /// it in `phone_state`, where the 对话 model reads it. Read-only adb, never the screen, so it
    /// runs alongside skills and takeovers.
    pub async fn check_phone(
        &self,
        phone_id: &str,
        serial: &str,
    ) -> anyhow::Result<loop_core::devinfo::DeviceInfo> {
        use loop_core::devinfo;
        let out =
            loop_device::adb::run_serial(serial, &["shell", &devinfo::probe_script()]).await?;
        let info = devinfo::parse(&out, &self.skill_files());
        anyhow::ensure!(
            !info.model.is_empty() || info.battery.is_some(),
            "the phone answered nothing"
        );
        let apps = if devinfo::apps_stale(&self.store, phone_id).unwrap_or(true) {
            if !phone_id.starts_with("vmaos:") {
                if let Some(key) = loop_device::adb::device_key(serial).await {
                    loop_core::spaces::remember_device(&self.store, phone_id, serial, &key)?;
                }
            }
            match Device::new(serial, self.mirrors.clone()).user_apps().await {
                Ok(v) => Some(
                    v.into_iter()
                        .map(|a| devinfo::InstalledApp {
                            name: devinfo::app_name(&a.package),
                            package: a.package,
                            version: a.version,
                        })
                        .collect::<Vec<_>>(),
                ),
                Err(e) => {
                    log::debug!("user apps on {phone_id}: {e:#}");
                    None
                }
            }
        } else {
            None
        };
        if let Err(e) = devinfo::save(&self.store, phone_id, &info, apps.as_deref()) {
            log::warn!("phone state {phone_id}: {e:#}");
        }
        Ok(info)
    }

    /// Check every phone that answers (the rest keep their last check: "last seen").
    pub async fn check_phones(&self) {
        for p in loop_core::view::phones(&self.store).unwrap_or_default() {
            if self.stop.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            if loop_core::device_events::allowed(&self.store, &p.id).is_err() {
                continue;
            }
            if let Err(e) = self.check_phone(&p.id, &p.serial).await {
                log::debug!("phone check {}: {e:#}", p.id);
            }
        }
    }

    /// Current settings (re-read each time: the file is small and may have been edited).
    pub fn settings(&self) -> loop_core::settings::Settings {
        loop_core::settings::load(&self.paths.settings).unwrap_or_else(|e| {
            log::warn!("settings: {e:#}");
            let mut s = loop_core::settings::Settings::default();
            s.fill_defaults();
            s
        })
    }

    /// vmaos OpenAPI client from the settings' AK / SK, if configured.
    pub fn vmaos(&self) -> anyhow::Result<loop_device::vmaos::Client> {
        let v = self.settings().vmaos;
        if v.access_key.is_empty() || v.secret_key.is_empty() {
            anyhow::bail!("还没填云机的 AK / SK（设置 → 云机）");
        }
        loop_device::vmaos::Client::new(loop_device::vmaos::Credentials {
            access_key: v.access_key,
            secret_key: v.secret_key,
            base_url: if v.base_url.is_empty() {
                loop_device::vmaos::BASE_URL.into()
            } else {
                v.base_url
            },
        })
    }

    /// Bring every cloud phone's tunnel up (or back up: a session that ran out of time is
    /// replaced by a new one) and point its phone row at the current adb serial
    /// `127.0.0.1:<port>`. When the port had to change, the old adb connection and mirror are
    /// dropped and the UI is told, so nothing keeps using the dead serial.
    pub async fn ensure_cloud_phones(&self) {
        static CLOUD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _guard = CLOUD.lock().await;
        let rows = loop_core::view::cloud_phones(&self.store).unwrap_or_default();
        if rows.is_empty() {
            return;
        }
        let Ok(client) = self.vmaos() else {
            for p in rows {
                let _ = crate::device_link::cloud_state(&self.store, &p.id, false);
            }
            return;
        };
        for p in rows {
            let prefer = p
                .serial
                .as_deref()
                .and_then(|s| s.strip_prefix("127.0.0.1:"))
                .and_then(|x| x.parse().ok());
            match self.tunnels.ensure(&client, &p.code, prefer).await {
                Ok(serial) => {
                    let moved = p.serial.as_deref() != Some(serial.as_str());
                    let recovered = crate::device_link::link(&self.store, &p.id)
                        .is_ok_and(|l| l.state != "online");
                    if moved || !p.online {
                        if let Err(err) =
                            loop_core::view::set_phone_serial(&self.store, &p.id, &serial)
                        {
                            log::warn!("记录云机连接失败: {err:#}");
                            let _ = crate::device_link::cloud_state(&self.store, &p.id, false);
                            continue;
                        }
                    }
                    if moved || recovered {
                        self.orch.takeover(&p.id).invalidate_observation();
                    }
                    if let Err(err) = crate::device_link::cloud_state(&self.store, &p.id, true) {
                        log::warn!("更新云机状态失败: {err:#}");
                        continue;
                    }
                    if !moved {
                        if !p.online || recovered {
                            self.orch.notify("phone_connected", &p.id, serial);
                        }
                        continue;
                    }
                    if let Some(old) = p.serial.as_deref().filter(|s| s.contains(':')) {
                        log::info!("cloud phone {}: adb {old} → {serial}", p.code);
                        self.mirrors.stop(old);
                        let _ = loop_device::adb::disconnect(old).await;
                    }
                    self.orch.notify("phone_connected", &p.id, serial);
                }
                Err(e) => {
                    log::warn!("cloud phone {}: {e:#}", p.code);
                    let _ = crate::device_link::cloud_state(&self.store, &p.id, false);
                    if p.online {
                        self.orch.takeover(&p.id).invalidate_observation();
                        let _ = loop_core::view::set_phone_offline(&self.store, &p.id);
                        self.orch.notify("phone_offline", &p.id, format!("{e:#}"));
                    }
                }
            }
        }
    }

    /// Check connected phones and reconnect remembered WiFi phones that dropped.
    pub async fn reconnect_phones(self: &Arc<Self>, app: &tauri::AppHandle) {
        match crate::device_link::scan(self, None).await {
            Ok((phones, online)) => crate::sma_setup::phones::observe(app, self, &phones, &online),
            Err(e) => log::debug!("检查设备连接失败：{e:#}"),
        }
    }

    pub(crate) fn phone_host(&self) -> crate::phone_tools::PhoneHost {
        crate::phone_tools::PhoneHost {
            store: self.store.clone(),
            orch: self.orch.clone(),
            bus: self.bus.clone(),
            skills: self.paths.skills.clone(),
            pending: self.pending_errands.clone(),
            files: self.thread_files.clone(),
            mirrors: self.mirrors.clone(),
        }
    }

    /// Start (or restart) the model process. It reads the settings file itself (and again
    /// whenever it changes), so saving a model or key doesn't need a restart.
    pub async fn restart_agent(&self) {
        let (prog, args) = self.paths.agent.clone();
        if !prog.is_file() && prog.components().count() > 1 {
            log::warn!("agent not found at {}", prog.display());
            return;
        }
        // The PATH the user's own shell has: programs started from here (MCP servers: npx, node,
        // uvx…) are found even though an app opened from the Finder starts with a bare one.
        let login_path = tokio::task::spawn_blocking(loop_core::ext_mcp::login_path)
            .await
            .unwrap_or_default();
        let mut envs = vec![(
            "LOOP_SETTINGS".to_string(),
            self.paths.settings.to_string_lossy().into_owned(),
        )];
        if !login_path.is_empty() {
            envs.push(("PATH".to_string(), login_path));
        }
        // Interactive tools need host handles. Domain tools go through Core IPC.
        let (store, settings, bus, chats, approvals) = (
            self.store.clone(),
            self.paths.settings.clone(),
            self.bus.clone(),
            self.chats.clone(),
            self.approvals.clone(),
        );
        // The phone tools of the 对话 need the phones (the orchestrator), not only the store.
        let core = self.core.clone();
        let phone_host = self.phone_host();
        let computer_agent = self.agent.clone();
        let computer_questions = self.computer_questions.clone();
        let computer_threads = self.computer_threads.clone();
        let computer_store = self.store.clone();
        let computer_settings = self.paths.settings.clone();
        let computer_bus = self.bus.clone();
        let host: loop_core::agent::sidecar::Host = Arc::new(
            move |method: String, params: serde_json::Value| {
                let (store, settings, bus, chats, approvals) = (
                    store.clone(),
                    settings.clone(),
                    bus.clone(),
                    chats.clone(),
                    approvals.clone(),
                );
                let core = core.clone();
                let phone_host = phone_host.clone();
                let computer_agent = computer_agent.clone();
                let computer_questions = computer_questions.clone();
                let computer_threads = computer_threads.clone();
                let computer_store = computer_store.clone();
                let computer_settings = computer_settings.clone();
                let computer_bus = computer_bus.clone();
                Box::pin(async move {
                    if method == "computer_task_event" || method == "computer_task_finished" {
                        return crate::computer_task_cmds::event(&store, &bus, &params);
                    }
                    if method == "trace_event" {
                        let _ = crate::support::trace::event(&store, &params);
                        return Ok(serde_json::Value::Null);
                    }
                    if method == "chat_delta" {
                        // Nobody listening is fine: the answer still arrives whole.
                        let mut params = params;
                        chats.apply(&mut params);
                        bus.emit("chat-delta", params);
                        return Ok(serde_json::Value::Null);
                    }
                    if method == "computer_question" {
                        let thread = params["taskId"].as_str().and_then(|id| {
                            loop_core::computer_task::get(&computer_store, id)
                                .ok()
                                .map(|t| t.thread_id)
                        });
                        let mut modes = chats.watch(thread.as_deref().unwrap_or_default());
                        if modes.borrow().stopped {
                            return Ok(serde_json::json!({"response":{"answers":{}}}));
                        }
                        let id = loop_core::runlog::new_id("cq");
                        let raw = &params["params"];
                        let (tx, rx) = tokio::sync::oneshot::channel();
                        computer_questions.lock().unwrap().insert(id.clone(), tx);
                        let card = serde_json::json!({
                            "id": id, "kind": "computer-question", "server": "Codex",
                            "tool": "user_input", "level": "write", "args": "",
                            "questions": raw["questions"], "threadId": thread,
                        });
                        if !bus.emit("approval", &card) {
                            computer_questions.lock().unwrap().remove(&id);
                            return Ok(serde_json::json!({"response":{"answers":{}}}));
                        }
                        let answer = tokio::select! {
                            result = tokio::time::timeout(APPROVAL_WAIT, rx) => result.ok().and_then(Result::ok).unwrap_or_default(),
                            _ = modes.wait_for(|m| m.stopped) => String::new(),
                        };
                        computer_questions.lock().unwrap().remove(&id);
                        let qid = raw["questions"][0]["id"].as_str().unwrap_or("question");
                        let _ = bus.emit("approval", serde_json::json!({"id":id,"closed":true}));
                        return Ok(serde_json::json!({
                            "response": {"answers": {qid: {"answers": [answer]}}}
                        }));
                    }
                    if method == "computer_approval" {
                        let mut card = params;
                        let raw = card["params"].clone();
                        let tainted = card["tainted"].as_bool().unwrap_or(false);
                        card["operation"] = card["kind"].clone();
                        card["kind"] = serde_json::json!("computer");
                        card["server"] = serde_json::json!("Codex");
                        card["tool"] = serde_json::json!("computer");
                        card["level"] = serde_json::json!("exec");
                        card["args"] = serde_json::json!(
                            serde_json::to_string_pretty(&raw).unwrap_or_default()
                        );
                        // The Loop 话题 this task belongs to (not the short-lived Codex thread).
                        let loop_thread = card["taskId"].as_str().and_then(|id| {
                            loop_core::computer_task::get(&computer_store, id)
                                .ok()
                                .map(|t| t.thread_id)
                        });
                        if loop_thread
                            .as_deref()
                            .is_some_and(|id| chats.modes(id).stopped)
                        {
                            return Ok(serde_json::json!({"decision":"deny"}));
                        }
                        if let Some(decision) = auto_computer_decision(
                            &computer_settings,
                            &computer_threads,
                            loop_thread.as_deref(),
                            tainted,
                        ) {
                            return Ok(serde_json::json!({ "decision": decision }));
                        }
                        card["threadId"] = serde_json::json!(loop_thread);
                        let answer =
                            chat_approval(&chats, &bus, &approvals, &computer_settings, card)
                                .await?;
                        if !tainted
                            && answer["decision"].as_str() == Some("thread")
                            && let Some(t) = loop_thread
                        {
                            computer_threads.lock().unwrap().insert(t);
                        }
                        return Ok(answer);
                    }
                    if method == "approve" {
                        return chat_approval(&chats, &bus, &approvals, &settings, params).await;
                    }
                    anyhow::ensure!(method == "tool", "unknown request {method}");
                    let name = params["name"].as_str().unwrap_or("").to_string();
                    let mut args = params
                        .get("args")
                        .cloned()
                        .unwrap_or(serde_json::Value::Null);
                    if let Some(tid) = args["_thread"].as_str() {
                        anyhow::ensure!(!chats.modes(tid).stopped, "用户已停止任务");
                    }
                    if matches!(
                        name.as_str(),
                        "run_skill" | "phone_task" | "run_sma" | "publish_post"
                    ) && let Some(thread) = args["_thread"].as_str()
                        && let Some(id) = loop_core::chat::memory_account(&store, thread)?
                    {
                        if let Some(target) =
                            args["account"].as_str().filter(|x| !x.trim().is_empty())
                        {
                            anyhow::ensure!(
                                loop_core::assistant::resolve_account(&store, target)?.id == id,
                                "任务账号与当前话题不符，请另开话题"
                            );
                        }
                        args["account"] = serde_json::json!(id);
                    }
                    if matches!(
                        name.as_str(),
                        "account_task" | "account_channels" | "research_pages"
                    ) {
                        let state = computer_agent
                            .web_host
                            .get()
                            .and_then(std::sync::Weak::upgrade)
                            .ok_or_else(|| anyhow::anyhow!("桌面执行环境尚未就绪"))?;
                        let thread = args
                            .as_object_mut()
                            .and_then(|v| v.remove("_thread"))
                            .and_then(|v| v.as_str().map(str::to_owned))
                            .ok_or_else(|| anyhow::anyhow!("请从对话安排账号任务"))?;
                        if name == "research_pages" {
                            return Box::pin(crate::browser::public::from_chat(
                                &state, &thread, args,
                            ))
                            .await;
                        }
                        if name == "account_channels" {
                            return crate::browser::work::inventory(&state, &thread);
                        }
                        return Box::pin(crate::browser::work::start(
                            &state,
                            serde_json::from_value(args)?,
                            Some(&thread),
                        ))
                        .await;
                    }
                    if name == "about_loop" {
                        // Needs the settings (models, never keys) and the app's version.
                        return tokio::task::spawn_blocking(move || {
                            let mut st = loop_core::settings::load(&settings).unwrap_or_default();
                            st.fill_defaults();
                            loop_core::assistant::about(&store, &st, env!("CARGO_PKG_VERSION"))
                        })
                        .await?;
                    }
                    // Installing an extension from the chat: stage / install / cancel (the model process asks the user in between).
                    if matches!(name.as_str(), "ext_preview" | "ext_commit" | "ext_cancel") {
                        return crate::ext_cmds::chat_install(&settings, &name, args).await;
                    }
                    if crate::phone_tools::TOOLS.contains(&name.as_str()) {
                        return crate::phone_tools::call(&phone_host, &name, &args).await;
                    }
                    if name == "computer_capabilities" {
                        return crate::computer_task_cmds::readiness(&computer_settings);
                    }
                    if name == "computer_task" {
                        return crate::computer_task_cmds::create_and_start(
                            computer_agent.clone(),
                            computer_store.clone(),
                            computer_settings.clone(),
                            &phone_host.skills,
                            args["_thread"].as_str().unwrap_or_default(),
                            args["goal"].as_str().unwrap_or_default(),
                            args["folder"].as_str(),
                            args["readOnly"].as_bool().unwrap_or(false),
                            args["network"].as_bool().unwrap_or(false),
                            args["video"].as_bool().unwrap_or(false),
                            args["deliverables"].clone(),
                            computer_bus.clone(),
                        );
                    }
                    if name == "computer_task_stop" {
                        return crate::computer_task_cmds::stop(
                            computer_agent.clone(),
                            computer_store.clone(),
                            computer_bus.clone(),
                            args["id"].as_str().unwrap_or_default(),
                        )
                        .await
                        .map(|_| serde_json::json!({"ok":true}));
                    }
                    core.as_ref()
                        .ok_or_else(|| anyhow::anyhow!("核心进程尚未启动"))?
                        .call(loop_core::ipc::Command::Assistant { name, args })
                        .await
                        .map_err(anyhow::Error::msg)
                })
            },
        );
        match Sidecar::spawn_with_host(prog, args, envs, Some(host)).await {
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

/// A Codex computer approval the user already answered for good（设置里的「始终允许」）or for
/// this Loop topic（「这个话题都允许」）: no card, straight back with the same decision.
/// Tainted calls (after Codex read a web page) always ask again.
fn auto_computer_decision(
    settings: &std::path::Path,
    threads: &Arc<Mutex<std::collections::HashSet<String>>>,
    loop_thread: Option<&str>,
    tainted: bool,
) -> Option<&'static str> {
    if tainted {
        return None;
    }
    let s = loop_core::settings::load(settings).unwrap_or_default();
    if loop_core::ext_mcp::always(&s)
        .iter()
        .any(|a| a["server"] == "Codex" && a["tool"] == "computer")
    {
        return Some("always");
    }
    if let Some(t) = loop_thread
        && threads.lock().unwrap().contains(t)
    {
        return Some("thread");
    }
    None
}

/// A tool wants to write or run something: put a card in front of the user and wait for the answer
/// (`once` | `thread` | `always` | `deny`). Nobody to ask, or no answer in time, is a no. A
/// `always` is saved here, so it holds from the next message on.
async fn chat_approval(
    chats: &crate::bus::Chats,
    bus: &crate::bus::EventBus,
    approvals: &Approvals,
    settings: &std::path::Path,
    params: serde_json::Value,
) -> anyhow::Result<serde_json::Value> {
    let Some(tid) = params["threadId"].as_str().filter(|id| !id.is_empty()) else {
        return ask_user(bus, approvals, settings, params).await;
    };
    let mut modes = chats.watch(tid);
    let decision = |m: crate::bus::ChatModes| {
        if m.stopped {
            Some("deny")
        } else if m.full_access {
            Some("once")
        } else {
            None
        }
    };
    if let Some(answer) = decision(*modes.borrow_and_update()) {
        return Ok(serde_json::json!({"decision": answer}));
    }
    let id = loop_core::runlog::new_id("ap");
    let request = ask_with_id(bus, approvals, settings, params, id.clone());
    tokio::pin!(request);
    loop {
        tokio::select! {
            answer = &mut request => return answer,
            Ok(()) = modes.changed() => {
                if let Some(answer) = decision(*modes.borrow_and_update()) {
                    approvals.lock().unwrap().remove(&id);
                    bus.emit("approval", serde_json::json!({"id": id, "closed": true}));
                    return Ok(serde_json::json!({"decision": answer}));
                }
            }
        }
    }
}

async fn ask_user(
    bus: &crate::bus::EventBus,
    approvals: &Approvals,
    settings: &std::path::Path,
    params: serde_json::Value,
) -> anyhow::Result<serde_json::Value> {
    ask_with_id(
        bus,
        approvals,
        settings,
        params,
        loop_core::runlog::new_id("ap"),
    )
    .await
}

async fn ask_with_id(
    bus: &crate::bus::EventBus,
    approvals: &Approvals,
    settings: &std::path::Path,
    params: serde_json::Value,
    id: String,
) -> anyhow::Result<serde_json::Value> {
    use serde_json::json;
    let deny = || Ok(json!({ "decision": "deny" }));
    let (server, tool) = (
        params["server"].as_str().unwrap_or("").to_string(),
        params["tool"].as_str().unwrap_or("").to_string(),
    );
    let card_kind = params["kind"].as_str().unwrap_or("tool").to_string();
    // Asked because the model had read text someone else wrote: this one call only, never "for the topic" or "for good".
    let tainted = params["tainted"].as_bool().unwrap_or(false);
    let (tx, rx) = tokio::sync::oneshot::channel();
    approvals.lock().unwrap().insert(
        id.clone(),
        PendingApproval {
            server: server.clone(),
            tool: tool.clone(),
            reply: Some(tx),
        },
    );
    let mut card = params;
    card["id"] = json!(id);
    if !bus.emit("approval", &card) {
        approvals.lock().unwrap().remove(&id);
        return deny();
    }
    let answer = tokio::time::timeout(APPROVAL_WAIT, rx).await;
    // Tell the page the question is over (answered, or timed out): its card goes away.
    let _ = bus.emit("approval", json!({ "id": id, "closed": true }));
    let mut pending = approvals.lock().unwrap();
    if pending.remove(&id).is_none() {
        return deny();
    }
    let decision = match answer {
        Ok(Ok(d)) if matches!(d.as_str(), "once" | "thread" | "always") => d,
        _ => return deny(),
    };
    // Only a tool can be allowed for good or for a topic; installing something is asked every time.
    let is_tool = matches!(card_kind.as_str(), "tool" | "computer") && !tainted;
    let decision = if is_tool {
        decision
    } else {
        "once".to_string()
    };
    if decision == "always"
        && let Err(e) = loop_core::ext_mcp::add_always(settings, &server, &tool)
    {
        log::warn!("remember always: {e:#}");
    }
    Ok(json!({ "decision": decision }))
}

fn which_bun() -> PathBuf {
    if let Ok(p) = std::env::var("LOOP_BUN") {
        return p.into();
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default();
    for c in [
        home.join(".bun/bin/bun"),
        "/opt/homebrew/bin/bun".into(),
        "/usr/local/bin/bun".into(),
    ] {
        if c.is_file() {
            return c;
        }
    }
    "bun".into()
}

#[cfg(test)]
mod approval_tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn chat_access_is_scoped_and_stop_releases_pending_approval() {
        let chats = crate::bus::Chats::default();
        let bus = crate::bus::EventBus::new();
        let mut events = bus.subscribe();
        let approvals: Approvals = Arc::default();
        let path = settings_file("chat-modes");
        let ask = |thread: &str| {
            chat_approval(
                &chats,
                &bus,
                &approvals,
                &path,
                json!({"threadId": thread, "kind":"plan"}),
            )
        };
        chats.update("a", |m| m.full_access = true);
        assert_eq!(ask("a").await.unwrap()["decision"], "once");
        assert!(events.try_recv().is_err());
        for stop in [false, true] {
            chats.update("b", |m| *m = Default::default());
            let change = async {
                let card = events.recv().await.unwrap().payload;
                assert_eq!(card["threadId"], "b");
                chats.update("b", |m| {
                    m.full_access = !stop;
                    m.stopped = stop;
                });
            };
            let (answer, _) = tokio::join!(ask("b"), change);
            assert_eq!(
                answer.unwrap()["decision"],
                if stop { "deny" } else { "once" }
            );
            assert_eq!(events.recv().await.unwrap().payload["closed"], true);
            assert!(approvals.lock().unwrap().is_empty());
        }
        assert!(chats.modes("a").full_access);
    }

    fn settings_file(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("loop-approve-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let p = d.join("settings.json");
        std::fs::write(&p, "{}").unwrap();
        p
    }

    /// The page's side: take the card off the stream and answer it.
    async fn answer(
        rx: &mut tokio::sync::broadcast::Receiver<crate::bus::HostEvent>,
        approvals: &Approvals,
        decision: &str,
    ) -> serde_json::Value {
        // (A card that was closed is the end of an earlier question, not a new one.)
        let card = loop {
            let ev = rx.recv().await.unwrap();
            assert_eq!(ev.name, "approval");
            let c = ev.payload;
            if c["closed"] != true {
                break c;
            }
        };
        let id = card["id"].as_str().unwrap().to_string();
        let tx = approvals
            .lock()
            .unwrap()
            .get_mut(&id)
            .and_then(|p| p.reply.take())
            .expect("a question is waiting");
        tx.send(decision.into()).unwrap();
        card
    }

    #[tokio::test]
    async fn revoked_unconsumed_answer_cannot_restore_the_grant() {
        let stream = crate::bus::EventBus::new();
        let mut rx = stream.subscribe();
        let approvals: Approvals = Arc::default();
        let path = settings_file("revoke-pending");
        let (a2, p2) = (approvals.clone(), path.clone());
        let task = tokio::spawn(async move {
            ask_user(
                &stream,
                &a2,
                &p2,
                json!({"kind":"tool","server":"fs","tool":"write"}),
            )
            .await
            .unwrap()
        });
        answer(&mut rx, &approvals, "always").await;
        revoke_approval(&approvals, &path, "fs", "write").unwrap();
        assert_eq!(task.await.unwrap()["decision"], "deny");
        assert!(loop_core::ext_mcp::always(&loop_core::settings::load(&path).unwrap()).is_empty());
    }

    #[tokio::test]
    async fn the_card_carries_the_call_and_the_answer_goes_back() {
        let stream = crate::bus::EventBus::new();
        let mut rx = stream.subscribe();
        let approvals: Approvals = Arc::default();
        let path = settings_file("once");
        let p = json!({ "kind": "tool", "server": "fs", "tool": "write_file", "level": "exec", "args": "{\"path\":\"/tmp/a\"}", "threadId": "t1" });
        let (a2, p2) = (approvals.clone(), path.clone());
        let s2 = stream.clone();
        let task = tokio::spawn(async move { ask_user(&s2, &a2, &p2, p).await.unwrap() });
        let card = answer(&mut rx, &approvals, "once").await;
        assert_eq!(
            (
                card["server"].as_str(),
                card["tool"].as_str(),
                card["level"].as_str()
            ),
            (Some("fs"), Some("write_file"), Some("exec"))
        );
        assert_eq!(task.await.unwrap(), json!({ "decision": "once" }));
        // The page is told the question is over.
        assert_eq!(rx.recv().await.unwrap().payload["closed"], true);
        // "once" is not remembered.
        assert!(loop_core::ext_mcp::always(&loop_core::settings::load(&path).unwrap()).is_empty());
        assert!(approvals.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn always_is_saved_and_a_bad_answer_is_a_no() {
        let stream = crate::bus::EventBus::new();
        let mut rx = stream.subscribe();
        let approvals: Approvals = Arc::default();
        let path = settings_file("always");
        let (a2, p2, s2) = (approvals.clone(), path.clone(), stream.clone());
        let task = tokio::spawn(async move {
            ask_user(
                &s2,
                &a2,
                &p2,
                json!({ "server": "fs", "tool": "write_file" }),
            )
            .await
            .unwrap()
        });
        answer(&mut rx, &approvals, "always").await;
        assert_eq!(task.await.unwrap(), json!({ "decision": "always" }));
        assert_eq!(
            loop_core::ext_mcp::always(&loop_core::settings::load(&path).unwrap()),
            vec![json!({ "server": "fs", "tool": "write_file" })]
        );

        let (a2, p2, s2) = (approvals.clone(), path.clone(), stream.clone());
        let task = tokio::spawn(async move {
            ask_user(&s2, &a2, &p2, json!({ "server": "fs", "tool": "x" }))
                .await
                .unwrap()
        });
        answer(&mut rx, &approvals, "sure-why-not").await;
        assert_eq!(task.await.unwrap(), json!({ "decision": "deny" }));
    }

    #[tokio::test]
    async fn an_install_is_asked_every_time_whatever_the_page_says() {
        let stream = crate::bus::EventBus::new();
        let mut rx = stream.subscribe();
        let approvals: Approvals = Arc::default();
        let path = settings_file("install");
        let (a2, p2, s2) = (approvals.clone(), path.clone(), stream.clone());
        let task = tokio::spawn(async move {
            ask_user(&s2, &a2, &p2, json!({ "kind": "install", "server": "Loop", "tool": "安装", "args": "技能「甲」" })).await.unwrap()
        });
        answer(&mut rx, &approvals, "always").await;
        assert_eq!(task.await.unwrap(), json!({ "decision": "once" }));
        assert!(
            loop_core::ext_mcp::always(&loop_core::settings::load(&path).unwrap()).is_empty(),
            "nothing is remembered for an install"
        );
    }

    #[tokio::test]
    async fn a_call_asked_because_of_what_was_read_is_allowed_once_and_never_remembered() {
        let stream = crate::bus::EventBus::new();
        let mut rx = stream.subscribe();
        let approvals: Approvals = Arc::default();
        let path = settings_file("tainted");
        let (a2, p2, s2) = (approvals.clone(), path.clone(), stream.clone());
        let task = tokio::spawn(async move {
            ask_user(&s2, &a2, &p2, json!({ "kind": "tool", "server": "loop", "tool": "shell", "level": "exec", "args": "{}", "tainted": true })).await.unwrap()
        });
        let card = answer(&mut rx, &approvals, "always").await;
        assert_eq!(card["tainted"], true, "the page is told why it is asked");
        assert_eq!(task.await.unwrap(), json!({ "decision": "once" }));
        assert!(loop_core::ext_mcp::always(&loop_core::settings::load(&path).unwrap()).is_empty());
    }

    #[tokio::test]
    async fn nobody_to_ask_is_a_no() {
        // No window and no phone listening.
        let stream = crate::bus::EventBus::new();
        let approvals: Approvals = Arc::default();
        let r = ask_user(
            &stream,
            &approvals,
            &settings_file("none"),
            json!({ "server": "fs", "tool": "x" }),
        )
        .await
        .unwrap();
        assert_eq!(r, json!({ "decision": "deny" }));
        assert!(approvals.lock().unwrap().is_empty());
    }

    #[test]
    fn computer_approvals_are_auto_answered_after_always_or_for_the_same_topic() {
        let threads: Arc<Mutex<std::collections::HashSet<String>>> = Arc::default();
        let path = settings_file("computer-always");
        assert_eq!(
            auto_computer_decision(&path, &threads, Some("t1"), false),
            None
        );
        loop_core::ext_mcp::add_always(&path, "Codex", "computer").unwrap();
        assert_eq!(
            auto_computer_decision(&path, &threads, Some("t1"), false),
            Some("always")
        );
        // Something read from a web page: ask again.
        assert_eq!(
            auto_computer_decision(&path, &threads, Some("t1"), true),
            None
        );

        let other = settings_file("computer-thread");
        threads.lock().unwrap().insert("t2".into());
        assert_eq!(
            auto_computer_decision(&other, &threads, Some("t2"), false),
            Some("thread")
        );
        assert_eq!(
            auto_computer_decision(&other, &threads, Some("t3"), false),
            None
        );
    }
}
