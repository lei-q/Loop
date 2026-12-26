//! This computer's side of the relay (doc/MOBILE.md §3, §6): connect out, stay connected, pair
//! phones, and answer their requests through the same command table the window uses
//! (`dispatch.rs`, with a phone's rights). Everything a phone says arrives sealed (`loop-e2e`):
//! the relay in the middle cannot read it.
//!
//! Configured in 设置 → 手机 App (kept in `~/.loop/relay.json`). Environment variables win over it,
//! and what the installer was built with fills in what is left (`LOOP_DEFAULT_RELAY_URL`,
//! `LOOP_DEFAULT_RELAY_TOKEN`, passed by the release workflow). Without an address and a token
//! nothing connects and pairing says so:
//!   LOOP_RELAY_URL      wss://relay-host:7878
//!   LOOP_RELAY_TOKEN    the relay's shared token
//!   LOOP_RELAY_ACCOUNT  which account's phones may reach this computer (default: made once, kept)
//!   LOOP_RELAY_HOST_ID  (optional) a stable id for this computer, default `host-<hostname>`
//!   LOOP_RELAY_NAME     (optional) what phones call it, default 「电脑」
//! Kept in `~/.loop/`: `host_key.json` (this computer's key, private) and `paired.json` (the
//! phones it knows).

use crate::commands::AppState;
use crate::dispatch::{self, Origin};
use crate::takeover::Client;
use loop_e2e::driver::{Action, HostDriver};
use loop_e2e::host::{Host, PairedDevice, Pending, Registry};
use loop_e2e::{KeyPair, PairingLink, b64};
use loop_protocol::client::{Hello, Link};
use loop_protocol::{Frame, Role};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, watch};

/// Built into the installer by the release workflow, so a fresh install knows where the relay is.
/// Only the address: the token is made on this computer (`new_token`), never shipped.
const DEFAULT_URL: Option<&str> = option_env!("LOOP_DEFAULT_RELAY_URL");

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub url: String,
    pub token: String,
    pub account: String,
    pub host_id: String,
    pub name: String,
}

/// What the user set in 设置 → 手机 App. A missing value means: use the default.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct Saved {
    url: Option<String>,
    token: Option<String>,
    account: Option<String>,
}

struct Effective {
    url: Option<String>,
    token: Option<String>,
    account: Option<String>,
}

/// The first non-blank of: the environment, what was saved, what the installer brought.
fn pick(env: Option<String>, saved: &Option<String>, built_in: Option<&str>) -> Option<String> {
    [env, saved.clone(), built_in.map(String::from)]
        .into_iter()
        .flatten()
        .map(|s| String::from(s.trim()))
        .find(|s| !s.is_empty())
}

fn effective(
    get: &impl Fn(&str) -> Option<String>,
    saved: &Saved,
    default_url: Option<&str>,
) -> Effective {
    Effective {
        url: pick(get("LOOP_RELAY_URL"), &saved.url, default_url),
        token: pick(get("LOOP_RELAY_TOKEN"), &saved.token, None),
        account: pick(get("LOOP_RELAY_ACCOUNT"), &saved.account, None),
    }
}

impl Config {
    /// `None` = not configured (no address) or incomplete (no token / account).
    fn resolve(
        get: impl Fn(&str) -> Option<String>,
        saved: &Saved,
        default_url: Option<&str>,
    ) -> Option<Config> {
        let e = effective(&get, saved, default_url);
        let url = e.url?;
        let (Some(token), Some(account)) = (e.token, e.account) else {
            log::warn!(
                "relay: {url} is set but there is no token / account for it: not connecting"
            );
            return None;
        };
        let host_id = get("LOOP_RELAY_HOST_ID").unwrap_or_else(|| {
            format!(
                "host-{}",
                get("HOSTNAME")
                    .or_else(|| get("COMPUTERNAME"))
                    .or_else(|| get("HOST"))
                    .unwrap_or_else(|| "computer".into())
            )
        });
        let name = get("LOOP_RELAY_NAME").unwrap_or_else(|| "电脑".into());
        Some(Config {
            url,
            token,
            account,
            host_id,
            name,
        })
    }
}

// ---- what is kept on disk ----

/// Write a file only its owner can read (keys, the list of paired phones).
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    {
        use std::io::Write;
        #[cfg(unix)]
        let mut f = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&tmp)?
        };
        #[cfg(not(unix))]
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
    }
    std::fs::rename(&tmp, path)
}

/// This computer's key: made once, kept.
fn load_or_create_keys(path: &Path) -> KeyPair {
    if let Some(k) = std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice::<KeyPair>(&b).ok())
    {
        return k;
    }
    let k = KeyPair::generate();
    if let Err(e) = write_private(path, &serde_json::to_vec(&k).unwrap()) {
        log::warn!(
            "relay: cannot save this computer's key ({e}); phones will have to pair again after a restart"
        );
    }
    k
}

fn load_registry(path: &Path) -> Registry {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_registry(path: &Path, r: &Registry) {
    if let Err(e) = write_private(path, &serde_json::to_vec_pretty(r).unwrap()) {
        log::warn!("relay: cannot save the list of paired phones: {e}");
    }
}

fn load_saved(path: &Path) -> Saved {
    std::fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_saved(path: &Path, s: &Saved) -> Result<(), String> {
    write_private(path, &serde_json::to_vec_pretty(s).unwrap())
        .map_err(|e| format!("存不下中继设置：{e}"))
}

/// The account name for this computer and its phones: 128 random bits, made once. A relay without a
/// shared token lets whoever knows it connect as a phone, so it is as secret as a token.
fn new_account() -> String {
    format!("acct-{:032x}", rand::random::<u128>())
}

/// This computer's relay token. The relay remembers it the first time it sees the account and from
/// then on only this computer can speak for it.
fn new_token() -> String {
    (0..24)
        .map(|_| format!("{:02x}", rand::random::<u8>()))
        .collect()
}

fn now() -> i64 {
    loop_core::runlog::now_ms()
}

// ---- the handle the commands use ----

// FileWorker polls every five seconds. A paired id alone is not a reachable receiver.
#[derive(Default)]
struct FilePresence(std::collections::HashMap<String, (String, std::time::Instant)>);
impl FilePresence {
    fn seen(&mut self, conn: &str, device: &str) {
        self.0
            .insert(conn.into(), (device.into(), std::time::Instant::now()));
    }
    fn ready(&self, conn: &str, device: &str) -> bool {
        self.0
            .get(conn)
            .is_some_and(|(id, at)| id == device && at.elapsed() < Duration::from_secs(16))
    }
}
type Receivers = Arc<Mutex<FilePresence>>;

pub fn file_receivers() -> Vec<PairedDevice> {
    let Some(h) = current() else { return vec![] };
    if !h.online.load(Ordering::SeqCst) {
        return vec![];
    }
    let live = h.driver.lock().unwrap().host.live();
    let seen = h.receivers.lock().unwrap();
    live.into_iter()
        .filter_map(|(conn, d)| seen.ready(&conn, &d.id).then_some(d))
        .collect()
}

#[test]
fn file_presence_requires_recent_activity_on_this_connection() {
    let mut seen = FilePresence::default();
    assert!(!seen.ready("c", "A"));
    seen.seen("c", "A");
    assert!(seen.ready("c", "A"));
    assert!(!seen.ready("c", "B"));
    assert!(!seen.ready("new", "A"));
    seen.0.get_mut("c").unwrap().1 -= Duration::from_secs(17);
    assert!(!seen.ready("c", "A"));
    seen.seen("c", "A");
    seen.0.clear();
    assert!(!seen.ready("c", "A"));
}

pub struct RelayHandle {
    receivers: Receivers,
    cfg: Config,
    driver: Arc<Mutex<HostDriver>>,
    registry_path: PathBuf,
    /// Frames to put on the wire (the answer to an approval): the link's main loop sends them.
    out: mpsc::Sender<Frame>,
    /// Ends this link and its reconnect loop (the settings changed).
    stop: watch::Sender<bool>,
    /// Connected to the relay right now.
    online: Arc<AtomicBool>,
}

/// The link in use. Replaced whenever the relay settings change.
static HANDLE: Mutex<Option<Arc<RelayHandle>>> = Mutex::new(None);
/// One `start` at a time: two quick saves must not leave two links up.
static APPLY: Mutex<()> = Mutex::new(());

fn current() -> Option<Arc<RelayHandle>> {
    HANDLE.lock().unwrap().clone()
}

/// Stay awake exactly while a paired phone could need this computer.
fn refresh_keep_awake(d: &HostDriver) {
    crate::keep_awake::set(crate::keep_awake::wanted(
        true,
        d.host.registry().devices.len(),
    ));
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileStatus {
    /// A relay address and token are known (set, saved or built in).
    pub configured: bool,
    /// Connected to the relay now.
    pub online: bool,
    pub devices: usize,
    pub keep_awake: crate::keep_awake::State,
}

pub fn status() -> MobileStatus {
    let (configured, online, devices) = match current() {
        Some(h) => (
            true,
            h.online.load(Ordering::SeqCst),
            h.driver.lock().unwrap().host.registry().devices.len(),
        ),
        None => (false, false, 0),
    };
    MobileStatus {
        configured,
        online,
        devices,
        keep_awake: crate::keep_awake::state(),
    }
}

fn handle() -> Result<Arc<RelayHandle>, String> {
    current().ok_or_else(|| String::from("还没有配置中继：到「设置 → 手机 App」填中继地址和口令"))
}

fn dir() -> PathBuf {
    loop_core::settings::path()
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default()
}

fn saved_path() -> PathBuf {
    dir().join("relay.json")
}

/// What the settings page shows: the values in effect, wherever they came from.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelayView {
    pub url: String,
    pub token: String,
    pub account: String,
    /// Some of it comes from `LOOP_RELAY_*` environment variables: those win, so editing here changes nothing.
    pub from_env: bool,
}

fn from_env_set() -> bool {
    ["LOOP_RELAY_URL", "LOOP_RELAY_TOKEN", "LOOP_RELAY_ACCOUNT"]
        .iter()
        .any(|k| std::env::var(k).is_ok_and(|v| !v.trim().is_empty()))
}

pub fn relay_view() -> RelayView {
    let e = effective(
        &|k| std::env::var(k).ok(),
        &load_saved(&saved_path()),
        DEFAULT_URL,
    );
    RelayView {
        url: e.url.unwrap_or_default(),
        token: e.token.unwrap_or_default(),
        account: e.account.unwrap_or_default(),
        from_env: from_env_set(),
    }
}

fn non_blank(s: &str) -> Option<String> {
    Some(String::from(s.trim())).filter(|s| !s.is_empty())
}

/// Save what the user typed and reconnect at once. A blank field goes back to the default; a blank
/// token or account is made anew (a new account means phones paired under the old one pair again).
pub fn relay_save(state: AppState, url: &str, token: &str, account: &str) -> Result<(), String> {
    if from_env_set() {
        return Err("中继由环境变量（LOOP_RELAY_*）设置，改环境变量后重启 Loop".into());
    }
    let (url, token, account) = (non_blank(url), non_blank(token), non_blank(account));
    if let Some(u) = &url
        && !(u.starts_with("ws://") || u.starts_with("wss://"))
    {
        return Err("中继地址要以 ws:// 或 wss:// 开头".into());
    }
    for (what, v) in [("中继地址", &url), ("口令", &token), ("账号", &account)] {
        if v.as_ref()
            .is_some_and(|v| v.len() > 128 || v.chars().any(char::is_control))
        {
            return Err(format!("{what}太长或含有控制字符"));
        }
    }
    let path = saved_path();
    save_saved(
        &path,
        &Saved {
            url,
            token,
            account,
        },
    )?;
    start(state);
    Ok(())
}

/// Start over: a new account and token (the relay learns them when this computer connects) and no
/// paired phones: they hold the old account and could not reach this computer anyway.
/// For a relay that wants one shared token, type that token in instead.
pub fn relay_reset(state: AppState) -> Result<(), String> {
    if from_env_set() {
        return Err("中继由环境变量（LOOP_RELAY_*）设置，改环境变量后重启 Loop".into());
    }
    let path = saved_path();
    let mut saved = load_saved(&path);
    saved.account = Some(new_account());
    saved.token = Some(new_token());
    save_saved(&path, &saved)?;
    save_registry(&dir().join("paired.json"), &Registry::default());
    start(state);
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairOffer {
    /// What the QR code holds (`loop://pair/…`).
    pub link: String,
    pub svg: String,
    pub expires_at: i64,
}

/// Show a QR code for a phone to scan. A code works once and for five minutes.
pub fn pair_start() -> Result<PairOffer, String> {
    let h = handle()?;
    let mut d = h.driver.lock().unwrap();
    let t = now();
    let code = d.host.offer(t);
    let link = PairingLink {
        relay: h.cfg.url.clone(),
        account: h.cfg.account.clone(),
        host: h.cfg.host_id.clone(),
        name: h.cfg.name.clone(),
        key: b64(&d.host.public_key()),
        code: b64(&code),
    }
    .encode();
    let svg = crate::account::qr_svg(&link).map_err(|e| format!("{e:#}"))?;
    Ok(PairOffer {
        link,
        svg,
        expires_at: t + loop_e2e::host::OFFER_MS,
    })
}

pub fn pair_cancel() -> Result<(), String> {
    let h = handle()?;
    h.driver.lock().unwrap().host.cancel_offer();
    Ok(())
}

/// Phones that scanned the code and wait for the user's yes.
pub fn pair_pending() -> Result<Vec<Pending>, String> {
    let h = handle()?;
    let pending = h.driver.lock().unwrap().host.pending(now());
    Ok(pending)
}

pub fn pair_answer(
    from: &str,
    approve: bool,
    files_only: bool,
) -> Result<Option<PairedDevice>, String> {
    let h = handle()?;
    let (frame, dev) = {
        let mut d = h.driver.lock().unwrap();
        if approve {
            let (dev, f) = d
                .approve_scoped(from, now(), files_only)
                .map_err(|e| e.to_string())?;
            save_registry(&h.registry_path, d.host.registry());
            refresh_keep_awake(&d);
            (f, Some(dev))
        } else {
            (d.reject(from).map_err(|e| e.to_string())?, None)
        }
    };
    h.out
        .try_send(frame)
        .map_err(|_| "连不上中继，手机收不到答复".to_string())?;
    Ok(dev)
}

pub fn paired_devices() -> Result<Vec<PairedDevice>, String> {
    let h = handle()?;
    let devices = h.driver.lock().unwrap().host.registry().devices.clone();
    Ok(devices)
}

/// Forget a phone: it can no longer connect, its open session ends, and what it held is released.
pub fn revoke(state: &AppState, device_id: &str) -> Result<(), String> {
    let h = handle()?;
    {
        let mut d = h.driver.lock().unwrap();
        if !d.host.revoke(device_id) {
            return Err("没有这部手机".into());
        }
        save_registry(&h.registry_path, d.host.registry());
        refresh_keep_awake(&d);
    }
    crate::exchange::revoke_device(device_id);
    crate::takeover::drop_client(&state.engine, device_id);
    Ok(())
}

// ---- the connection ----

/// Connect to the relay the settings name, if they name one. Called at launch and again whenever the
/// settings change: the old link ends first; this computer's key and the paired phones carry over.
pub fn start(state: AppState) {
    let _one_at_a_time = APPLY.lock().unwrap();
    let dir = dir();
    let saved_path = saved_path();
    let mut saved = load_saved(&saved_path);
    let env = |k: &str| std::env::var(k).ok();
    let have = effective(&env, &saved, None);
    // Nothing to set up by hand: this computer makes its own account name and token.
    if have.account.is_none() || have.token.is_none() {
        saved.account = saved.account.or_else(|| Some(new_account()));
        saved.token = saved.token.or_else(|| Some(new_token()));
        if let Err(e) = save_saved(&saved_path, &saved) {
            log::warn!("relay: {e}");
        }
    }
    if let Some(old) = HANDLE.lock().unwrap().take() {
        let _ = old.stop.send(true);
    }
    let Some(cfg) = Config::resolve(env, &saved, DEFAULT_URL) else {
        crate::keep_awake::set(false);
        log::info!("relay: not configured");
        return;
    };
    let keys = load_or_create_keys(&dir.join("host_key.json"));
    let registry_path = dir.join("paired.json");
    let driver = Arc::new(Mutex::new(HostDriver::new(
        Host::new(keys, cfg.name.clone(), load_registry(&registry_path)),
        cfg.host_id.clone(),
    )));
    let (out, out_rx) = mpsc::channel::<Frame>(64);
    let (stop_tx, mut stop) = watch::channel(false);
    let online = Arc::new(AtomicBool::new(false));
    let receivers = Receivers::default();
    *HANDLE.lock().unwrap() = Some(Arc::new(RelayHandle {
        receivers: receivers.clone(),
        cfg: cfg.clone(),
        driver: driver.clone(),
        registry_path,
        out,
        stop: stop_tx,
        online: online.clone(),
    }));
    refresh_keep_awake(&driver.lock().unwrap());
    log::info!(
        "relay: connecting to {} as {} ({})",
        cfg.url,
        cfg.host_id,
        cfg.account
    );
    tauri::async_runtime::spawn(async move {
        let mut out_rx = out_rx;
        let mut wait = Duration::from_secs(1);
        loop {
            let started = std::time::Instant::now();
            match session(
                &state,
                &cfg,
                &driver,
                &mut out_rx,
                &mut stop,
                &online,
                &receivers,
            )
            .await
            {
                Ok(()) => log::info!("relay: connection closed"),
                Err(e) => log::warn!("relay: {e:#}"),
            }
            receivers.lock().unwrap().0.clear();
            // Nothing a phone holds can be used or handed back while the link is down.
            crate::takeover::drop_remote(&state.engine);
            if state.engine.stop.load(std::sync::atomic::Ordering::SeqCst) || *stop.borrow() {
                return;
            }
            // A connection that held for a while starts the back-off over; one that fails at once backs off.
            if started.elapsed() > Duration::from_secs(30) {
                wait = Duration::from_secs(1);
            }
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = stop.changed() => return,
            }
            wait = (wait * 2).min(Duration::from_secs(30));
        }
    });
}

type Done = (String, String, Result<Value, String>);

/// Marks the link as down when a session ends, however it ends.
struct OnOffline(Arc<AtomicBool>);
impl Drop for OnOffline {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

async fn session(
    state: &AppState,
    cfg: &Config,
    driver: &Arc<Mutex<HostDriver>>,
    out_rx: &mut mpsc::Receiver<Frame>,
    stop: &mut watch::Receiver<bool>,
    online: &Arc<AtomicBool>,
    receivers: &Receivers,
) -> anyhow::Result<()> {
    let hello = Hello {
        role: Role::Host,
        account: cfg.account.clone(),
        id: cfg.host_id.clone(),
        name: cfg.name.clone(),
        token: cfg.token.clone(),
    };
    // Not while connecting either: a link the settings replaced must not take the new one's place on the relay.
    let (mut link, _) = tokio::select! {
        r = Link::connect(&cfg.url, hello) => r?,
        _ = stop.changed() => return Ok(()),
    };
    log::info!("relay: online");
    online.store(true, Ordering::SeqCst);
    let _offline = OnOffline(online.clone());
    let mut events = state.engine.bus.subscribe();
    // Tell the relay when work is next due, so it can warn if this computer drops off before then.
    let mut report = tokio::time::interval(Duration::from_secs(60));
    // Answers come from tasks, one per request, so a slow command does not hold up the others.
    let (done_tx, mut done_rx) = mpsc::channel::<Done>(256);
    loop {
        tokio::select! {
            f = link.recv() => {
                let Some(f) = f? else { return Ok(()) };
                if let Frame::Error { message } = &f { anyhow::bail!("the relay said: {message}") }
                let actions = driver.lock().unwrap().on_frame(f, now());
                for a in actions {
                    match a {
                        Action::Send(f) => link.send(&f).await?,
                        Action::Run { conn, id, device, cmd, args, confirmed } => {
                            if cmd=="loop_exchange_mobile" && matches!(args["op"].as_str(),Some("list"|"read"|"append"|"ack")) {
                                receivers.lock().unwrap().seen(&conn,&device.id);
                            }
                            let (host, tx) = (state.clone(), done_tx.clone());
                            tokio::spawn(async move {
                                // The phone's rights: what a phone may do, and Face ID only if it proved it.
                                let who = Client { id: device.id, name: device.name };
                                let r = if cmd=="loop_exchange_mobile" && args["op"]=="access"{
                                    Ok(json!({"filesOnly":device.files_only}))
                                }else if device.files_only && cmd!="loop_exchange_mobile" {
                                    Err("此设备仅允许收发文件".into())
                                }else{
                                    dispatch::call(host, who, Origin::Remote { confirmed }, &cmd, args).await
                                };
                                let _ = tx.send((conn, id, r)).await;
                            });
                        }
                        Action::PairRequest(p) => {
                            log::info!("relay: {} wants to pair", p.name);
                            state.engine.bus.emit("pair-request", json!(p));
                            state.engine.bus.emit("changed", json!([]));
                        }
                        Action::Left { conn, device } => {
                            receivers.lock().unwrap().0.remove(&conn);
                            if let Some(dev) = device {
                                log::info!("relay: {} ({conn}) left", dev.name);
                                crate::takeover::drop_client(&state.engine, &dev.id);
                            }
                        }
                    }
                }
            }
            Some((conn, id, r)) = done_rx.recv() => {
                let frame = driver.lock().unwrap().reply(&conn, &id, r);
                if let Some(f) = frame { link.send(&f).await?; }
            }
            Some(f) = out_rx.recv() => link.send(&f).await?,
            _ = stop.changed() => return Ok(()),
            _ = report.tick() => {
                let next = loop_core::view::next_task_at(&state.engine.store).unwrap_or(None);
                link.send(&Frame::Status { next_task_at: next }).await?;
            }
            ev = events.recv() => {
                match ev {
                    Ok(ev) => {
                        // One sealed frame per connected phone: each has its own key.
                        let frames = driver.lock().unwrap().events(&ev.name, &ev.payload);
                        for f in frames { link.send(&f).await?; }
                    }
                    // Some events were missed (a burst): the phone refreshes on the next `changed`.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => return Ok(()),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let m: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |k| m.get(k).cloned()
    }

    fn resolve(pairs: &[(&str, &str)], saved: &Saved, default_url: Option<&str>) -> Option<Config> {
        Config::resolve(env(pairs), saved, default_url)
    }

    fn made(url: Option<&str>) -> Saved {
        Saved {
            url: url.map(Into::into),
            token: Some("tok".into()),
            account: Some("acct".into()),
        }
    }

    #[test]
    fn nothing_connects_without_a_url() {
        assert_eq!(resolve(&[], &made(None), None), None);
        assert_eq!(resolve(&[("LOOP_RELAY_URL", " ")], &made(None), None), None);
    }

    #[test]
    fn a_url_without_a_token_or_account_is_not_enough() {
        assert_eq!(
            resolve(
                &[("LOOP_RELAY_URL", "ws://r:1")],
                &Saved {
                    token: Some("t".into()),
                    ..Default::default()
                },
                None
            ),
            None
        );
        assert_eq!(
            resolve(
                &[("LOOP_RELAY_URL", "ws://r:1")],
                &Saved {
                    account: Some("a".into()),
                    ..Default::default()
                },
                None
            ),
            None
        );
    }

    #[test]
    fn defaults_for_the_id_and_the_name() {
        let c = resolve(
            &[("LOOP_RELAY_URL", "ws://r:1"), ("HOSTNAME", "mbp")],
            &made(None),
            None,
        )
        .unwrap();
        assert_eq!((c.host_id.as_str(), c.name.as_str()), ("host-mbp", "电脑"));
        let c = resolve(
            &[
                ("LOOP_RELAY_URL", "ws://r:1"),
                ("COMPUTERNAME", "DESKTOP-1"),
            ],
            &made(None),
            None,
        )
        .unwrap();
        assert_eq!(c.host_id, "host-DESKTOP-1", "Windows has no HOSTNAME");
        let c = resolve(
            &[
                ("LOOP_RELAY_URL", "ws://r:1"),
                ("LOOP_RELAY_HOST_ID", "home"),
                ("LOOP_RELAY_NAME", "家里"),
            ],
            &made(None),
            None,
        )
        .unwrap();
        assert_eq!((c.host_id.as_str(), c.name.as_str()), ("home", "家里"));
    }

    #[test]
    fn a_fresh_install_connects_to_the_built_in_address_with_its_own_account_and_token() {
        let c = resolve(&[], &made(None), Some("wss://built:7878")).unwrap();
        assert_eq!(
            (c.url.as_str(), c.token.as_str(), c.account.as_str()),
            ("wss://built:7878", "tok", "acct")
        );
    }

    #[test]
    fn the_environment_beats_what_was_saved_and_that_beats_what_the_installer_brought() {
        let saved = made(Some("wss://saved"));
        let c = resolve(
            &[
                ("LOOP_RELAY_URL", "wss://env"),
                ("LOOP_RELAY_TOKEN", "from-env"),
            ],
            &saved,
            Some("wss://built"),
        )
        .unwrap();
        assert_eq!(
            (c.url.as_str(), c.token.as_str()),
            ("wss://env", "from-env")
        );
        let c = resolve(&[("LOOP_RELAY_URL", "  ")], &saved, Some("wss://built")).unwrap();
        assert_eq!(c.url, "wss://saved", "a blank variable is not a setting");
        let c = resolve(&[], &made(Some(" ")), Some("wss://built")).unwrap();
        assert_eq!(c.url, "wss://built");
    }

    #[test]
    fn saved_settings_survive_a_restart_and_a_broken_file_means_none() {
        let dir = scratch("saved");
        let path = dir.join("relay.json");
        assert_eq!(load_saved(&path), Saved::default());
        let s = Saved {
            url: Some("wss://r".into()),
            token: Some("t".into()),
            account: Some("a".into()),
        };
        save_saved(&path, &s).unwrap();
        assert_eq!(load_saved(&path), s);
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(load_saved(&path), Saved::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_account_and_the_token_are_random_and_long_enough_for_the_relay_to_take_them() {
        let (a, b) = (new_token(), new_token());
        assert!(a.len() >= 32 && a != b);
        let (x, y) = (new_account(), new_account());
        assert!(x.len() >= 24 && x != y);
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("loop-relay-link-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    #[test]
    fn this_computers_key_is_made_once_and_kept_private() {
        let dir = scratch("keys");
        let path = dir.join("host_key.json");
        let a = load_or_create_keys(&path);
        let b = load_or_create_keys(&path);
        assert_eq!(a.public, b.public, "the same key after a restart");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn paired_phones_survive_a_restart_and_a_broken_file_means_none() {
        let dir = scratch("paired");
        let path = dir.join("paired.json");
        assert!(load_registry(&path).devices.is_empty());
        let dev = PairedDevice {
            id: "ab".into(),
            name: "小林的 iPhone".into(),
            static_pub: "AA==".into(),
            confirm_pub: "BB==".into(),
            paired_at: 1,
            files_only: true,
        };
        save_registry(
            &path,
            &Registry {
                devices: vec![dev.clone()],
            },
        );
        assert_eq!(load_registry(&path).devices, vec![dev]);
        std::fs::write(&path, "not json").unwrap();
        assert!(load_registry(&path).devices.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
