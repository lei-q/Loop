//! This computer's side of the relay (doc/MOBILE.md §3, §6): connect out, stay connected, pair
//! phones, and answer their requests through the same command table the window uses
//! (`dispatch.rs`, with a phone's rights). Everything a phone says arrives sealed (`loop-e2e`):
//! the relay in the middle cannot read it.
//!
//! Configured with environment variables for now (the Loop account replaces them); with
//! `LOOP_RELAY_URL` unset nothing connects and pairing says so:
//!   LOOP_RELAY_URL      ws://relay-host:7878
//!   LOOP_RELAY_TOKEN    the relay's shared token
//!   LOOP_RELAY_ACCOUNT  which account's phones may reach this computer
//!   LOOP_RELAY_HOST_ID  (optional) a stable id for this computer, default `host-<hostname>`
//!   LOOP_RELAY_NAME     (optional) what phones call it, default 「电脑」
//!
//! Kept in `~/.loop/`: `host_key.json` (this computer's key, private) and `paired.json` (the
//! phones it knows).

use crate::commands::AppState;
use crate::dispatch::{self, Origin};
use crate::takeover::Client;
use loop_e2e::driver::{Action, HostDriver};
use loop_e2e::host::{Host, PairedDevice, Pending, Registry};
use loop_e2e::{KeyPair, PairingLink, b64};
use loop_proto::client::{Hello, Link};
use loop_proto::{Frame, Role};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::mpsc;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub url: String,
    pub token: String,
    pub account: String,
    pub host_id: String,
    pub name: String,
}

impl Config {
    /// `None` = not configured (no URL) or incomplete.
    pub fn from_env(get: impl Fn(&str) -> Option<String>) -> Option<Config> {
        let url = get("LOOP_RELAY_URL").filter(|s| !s.trim().is_empty())?;
        let (Some(token), Some(account)) = (get("LOOP_RELAY_TOKEN"), get("LOOP_RELAY_ACCOUNT")) else {
            log::warn!("LOOP_RELAY_URL is set but LOOP_RELAY_TOKEN / LOOP_RELAY_ACCOUNT are not: not connecting to the relay");
            return None;
        };
        let host_id = get("LOOP_RELAY_HOST_ID").unwrap_or_else(|| format!("host-{}", get("HOSTNAME").or_else(|| get("HOST")).unwrap_or_else(|| "computer".into())));
        let name = get("LOOP_RELAY_NAME").unwrap_or_else(|| "电脑".into());
        Some(Config { url, token, account, host_id, name })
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
            std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?
        };
        #[cfg(not(unix))]
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
    }
    std::fs::rename(&tmp, path)
}

/// This computer's key: made once, kept.
fn load_or_create_keys(path: &Path) -> KeyPair {
    if let Some(k) = std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<KeyPair>(&b).ok()) {
        return k;
    }
    let k = KeyPair::generate();
    if let Err(e) = write_private(path, &serde_json::to_vec(&k).unwrap()) {
        log::warn!("relay: cannot save this computer's key ({e}); phones will have to pair again after a restart");
    }
    k
}

fn load_registry(path: &Path) -> Registry {
    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save_registry(path: &Path, r: &Registry) {
    if let Err(e) = write_private(path, &serde_json::to_vec_pretty(r).unwrap()) {
        log::warn!("relay: cannot save the list of paired phones: {e}");
    }
}

fn now() -> i64 {
    loop_core::runlog::now_ms()
}

// ---- the handle the commands use ----

pub struct RelayHandle {
    cfg: Config,
    driver: Arc<Mutex<HostDriver>>,
    registry_path: PathBuf,
    /// Frames to put on the wire (the answer to an approval): the link's main loop sends them.
    out: mpsc::Sender<Frame>,
}

static HANDLE: OnceLock<Arc<RelayHandle>> = OnceLock::new();
/// Connected to the relay right now.
static ONLINE: AtomicBool = AtomicBool::new(false);

/// Stay awake exactly while a paired phone could need this computer.
fn refresh_keep_awake(d: &HostDriver) {
    crate::keep_awake::set(crate::keep_awake::wanted(true, d.host.registry().devices.len()));
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileStatus {
    /// LOOP_RELAY_* is set.
    pub configured: bool,
    /// Connected to the relay now.
    pub online: bool,
    pub devices: usize,
    pub keep_awake: crate::keep_awake::State,
}

pub fn status() -> MobileStatus {
    let (configured, devices) = match HANDLE.get() {
        Some(h) => (true, h.driver.lock().unwrap().host.registry().devices.len()),
        None => (false, 0),
    };
    MobileStatus { configured, online: ONLINE.load(Ordering::SeqCst), devices, keep_awake: crate::keep_awake::state() }
}

fn handle() -> Result<&'static Arc<RelayHandle>, String> {
    HANDLE.get().ok_or_else(|| "还没有配置中继：设置 LOOP_RELAY_URL、LOOP_RELAY_TOKEN、LOOP_RELAY_ACCOUNT 后重启 Loop".to_string())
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
    let link = PairingLink { relay: h.cfg.url.clone(), account: h.cfg.account.clone(), host: h.cfg.host_id.clone(), name: h.cfg.name.clone(), key: b64(&d.host.public_key()), code: b64(&code) }.encode();
    let svg = crate::account::qr_svg(&link).map_err(|e| format!("{e:#}"))?;
    Ok(PairOffer { link, svg, expires_at: t + loop_e2e::host::OFFER_MS })
}

pub fn pair_cancel() -> Result<(), String> {
    handle()?.driver.lock().unwrap().host.cancel_offer();
    Ok(())
}

/// Phones that scanned the code and wait for the user's yes.
pub fn pair_pending() -> Result<Vec<Pending>, String> {
    Ok(handle()?.driver.lock().unwrap().host.pending(now()))
}

pub fn pair_answer(from: &str, approve: bool) -> Result<Option<PairedDevice>, String> {
    let h = handle()?;
    let (frame, dev) = {
        let mut d = h.driver.lock().unwrap();
        if approve {
            let (dev, f) = d.approve(from, now()).map_err(|e| e.to_string())?;
            save_registry(&h.registry_path, d.host.registry());
            refresh_keep_awake(&d);
            (f, Some(dev))
        } else {
            (d.reject(from).map_err(|e| e.to_string())?, None)
        }
    };
    h.out.try_send(frame).map_err(|_| "连不上中继，手机收不到答复".to_string())?;
    Ok(dev)
}

pub fn paired_devices() -> Result<Vec<PairedDevice>, String> {
    Ok(handle()?.driver.lock().unwrap().host.registry().devices.clone())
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
    release_held_by(state, device_id);
    Ok(())
}

/// A phone went away: whatever it had taken over goes back to Loop.
fn release_held_by(state: &AppState, device_id: &str) {
    for (phone, holder) in state.engine.holders.all() {
        if holder.client.id == device_id {
            let _ = crate::takeover::set(&state.engine, &phone, &holder.client, false, false);
        }
    }
}

// ---- the connection ----

pub fn start(state: AppState) {
    let Some(cfg) = Config::from_env(|k| std::env::var(k).ok()) else { return };
    let dir = loop_core::settings::path().parent().map(Path::to_path_buf).unwrap_or_default();
    let keys = load_or_create_keys(&dir.join("host_key.json"));
    let registry_path = dir.join("paired.json");
    let driver = Arc::new(Mutex::new(HostDriver::new(Host::new(keys, cfg.name.clone(), load_registry(&registry_path)), cfg.host_id.clone())));
    let (out, out_rx) = mpsc::channel::<Frame>(64);
    if HANDLE.set(Arc::new(RelayHandle { cfg: cfg.clone(), driver: driver.clone(), registry_path, out })).is_err() {
        return;
    }
    refresh_keep_awake(&driver.lock().unwrap());
    log::info!("relay: connecting to {} as {} ({})", cfg.url, cfg.host_id, cfg.account);
    tauri::async_runtime::spawn(async move {
        let mut out_rx = out_rx;
        let mut wait = Duration::from_secs(1);
        loop {
            let started = std::time::Instant::now();
            match session(&state, &cfg, &driver, &mut out_rx).await {
                Ok(()) => log::info!("relay: connection closed"),
                Err(e) => log::warn!("relay: {e:#}"),
            }
            if state.engine.stop.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            // A connection that held for a while starts the back-off over; one that fails at once backs off.
            if started.elapsed() > Duration::from_secs(30) {
                wait = Duration::from_secs(1);
            }
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(30));
        }
    });
}

type Done = (String, String, Result<Value, String>);

/// Marks the link as down when a session ends, however it ends.
struct OnOffline;
impl Drop for OnOffline {
    fn drop(&mut self) {
        ONLINE.store(false, Ordering::SeqCst);
    }
}

async fn session(state: &AppState, cfg: &Config, driver: &Arc<Mutex<HostDriver>>, out_rx: &mut mpsc::Receiver<Frame>) -> anyhow::Result<()> {
    let hello = Hello { role: Role::Host, account: cfg.account.clone(), id: cfg.host_id.clone(), name: cfg.name.clone(), token: cfg.token.clone() };
    let (mut link, _) = Link::connect(&cfg.url, hello).await?;
    log::info!("relay: online");
    ONLINE.store(true, Ordering::SeqCst);
    let _offline = OnOffline;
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
                            let (host, tx) = (state.clone(), done_tx.clone());
                            tokio::spawn(async move {
                                // The phone's rights: what a phone may do, and Face ID only if it proved it.
                                let who = Client { id: device.id, name: device.name };
                                let r = dispatch::call(host, who, Origin::Remote { confirmed }, &cmd, args).await;
                                let _ = tx.send((conn, id, r)).await;
                            });
                        }
                        Action::PairRequest(p) => {
                            log::info!("relay: {} wants to pair", p.name);
                            state.engine.bus.emit("pair-request", json!(p));
                            state.engine.bus.emit("changed", json!([]));
                        }
                        Action::Left { conn, device } => {
                            if let Some(dev) = device {
                                log::info!("relay: {} ({conn}) left", dev.name);
                                release_held_by(state, &dev.id);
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
        let m: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |k| m.get(k).cloned()
    }

    #[test]
    fn nothing_connects_without_a_url() {
        assert_eq!(Config::from_env(env(&[])), None);
        assert_eq!(Config::from_env(env(&[("LOOP_RELAY_URL", " ")])), None);
    }

    #[test]
    fn a_url_without_a_token_or_account_is_not_enough() {
        assert_eq!(Config::from_env(env(&[("LOOP_RELAY_URL", "ws://r:1")])), None);
        assert_eq!(Config::from_env(env(&[("LOOP_RELAY_URL", "ws://r:1"), ("LOOP_RELAY_TOKEN", "t")])), None);
    }

    #[test]
    fn defaults_for_the_id_and_the_name() {
        let c = Config::from_env(env(&[("LOOP_RELAY_URL", "ws://r:1"), ("LOOP_RELAY_TOKEN", "t"), ("LOOP_RELAY_ACCOUNT", "a"), ("HOSTNAME", "mbp")])).unwrap();
        assert_eq!((c.host_id.as_str(), c.name.as_str()), ("host-mbp", "电脑"));
        let c = Config::from_env(env(&[("LOOP_RELAY_URL", "ws://r:1"), ("LOOP_RELAY_TOKEN", "t"), ("LOOP_RELAY_ACCOUNT", "a"), ("LOOP_RELAY_HOST_ID", "home"), ("LOOP_RELAY_NAME", "家里")])).unwrap();
        assert_eq!((c.host_id.as_str(), c.name.as_str()), ("home", "家里"));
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
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn paired_phones_survive_a_restart_and_a_broken_file_means_none() {
        let dir = scratch("paired");
        let path = dir.join("paired.json");
        assert!(load_registry(&path).devices.is_empty());
        let dev = PairedDevice { id: "ab".into(), name: "小林的 iPhone".into(), static_pub: "AA==".into(), confirm_pub: "BB==".into(), paired_at: 1 };
        save_registry(&path, &Registry { devices: vec![dev.clone()] });
        assert_eq!(load_registry(&path).devices, vec![dev]);
        std::fs::write(&path, "not json").unwrap();
        assert!(load_registry(&path).devices.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
