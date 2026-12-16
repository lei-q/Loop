//! The phone's connection to its computer, as one object the app holds (doc/MOBILE.md §3, §6).
//!
//! `pair` does the one-time pairing from a scanned code. `Phone::spawn` then keeps a session alive
//! in the background: it connects to the relay, sets up the encrypted session when the computer is
//! online, sets it up again whenever either side reconnects, and turns each call into a sealed
//! request. The app only sees `call(...)` and a stream of [`PhoneEvent`]s.

use crate::device::Device;
use crate::softkey::SoftKey;
use crate::{Inner, KeyPair, PairingLink, b64, unb64};
use loop_proto::client::{Hello, Link};
use loop_proto::{Frame, Kind, Peer, Role};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

/// Makes the biometric confirmation signature. On a phone this is the hardware key, unlocked by
/// Face ID / fingerprint; `SoftSigner` is a stand-in (no prompt).
pub trait Signer: Send + Sync {
    fn sign(&self, msg: &[u8]) -> Result<Vec<u8>, String>;
}

pub struct SoftSigner(pub SoftKey);
impl Signer for SoftSigner {
    fn sign(&self, msg: &[u8]) -> Result<Vec<u8>, String> {
        Ok(self.0.sign(msg))
    }
}

/// What the phone keeps between runs (the app saves it as JSON in its private storage).
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneState {
    pub keys: KeyPair,
    /// PKCS#8 of the software confirmation key (base64). Gone once the hardware key is used.
    pub confirm_pkcs8: String,
    pub relay: String,
    pub account: String,
    pub host: String,
    pub host_name: String,
    pub host_key: String,
    /// The id this phone uses at the relay.
    pub device_id: String,
    /// What the computer shows when it asks to approve this phone.
    pub name: String,
}

impl PhoneState {
    /// A new phone about to pair with the computer in `link`.
    pub fn for_link(link: &PairingLink, name: &str) -> PhoneState {
        let (_, pkcs8) = SoftKey::generate();
        PhoneState {
            keys: KeyPair::generate(),
            confirm_pkcs8: b64(&pkcs8),
            relay: link.relay.clone(),
            account: link.account.clone(),
            host: link.host.clone(),
            host_name: link.name.clone(),
            host_key: link.key.clone(),
            device_id: format!("phone-{:08x}", rand::random::<u32>()),
            name: name.chars().take(40).collect(),
        }
    }

    fn device(&self) -> Result<Device, String> {
        let key = SoftKey::from_pkcs8(&unb64(&self.confirm_pkcs8).map_err(|e| e.to_string())?)
            .ok_or("bad confirmation key")?;
        let host_key: [u8; 32] = unb64(&self.host_key)
            .map_err(|e| e.to_string())?
            .try_into()
            .map_err(|_| "bad host key")?;
        Ok(Device::new(
            self.keys.clone(),
            host_key,
            self.name.clone(),
            key.public(),
        ))
    }

    pub fn soft_signer(&self) -> Result<SoftSigner, String> {
        Ok(SoftSigner(
            SoftKey::from_pkcs8(&unb64(&self.confirm_pkcs8).map_err(|e| e.to_string())?)
                .ok_or("bad confirmation key")?,
        ))
    }

    fn hello(&self, token: &str) -> Hello {
        Hello {
            role: Role::Device,
            account: self.account.clone(),
            id: self.device_id.clone(),
            name: self.name.clone(),
            token: token.into(),
        }
    }
}

/// What the computer and the link are doing, for the screen.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum Status {
    /// Reaching the relay.
    Connecting,
    /// Encrypted session with the computer is up: calls work.
    Online,
    /// The relay is reachable but the computer is not connected to it.
    HostOffline,
    /// Cannot reach the relay (will retry).
    Reconnecting { reason: String },
    /// The computer does not know this phone any more (removed): pair again.
    Unpaired,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "t", rename_all = "kebab-case")]
pub enum PhoneEvent {
    Status(Status),
    /// Something happened on the computer (`changed`, `chat-delta`, `takeover`…).
    Evt {
        name: String,
        payload: Value,
    },
    /// The relay says the computer dropped off with work about to be missed.
    Alert {
        host: Peer,
        since: i64,
        next_task_at: Option<i64>,
    },
}

struct Call {
    cmd: String,
    args: Value,
    confirm: bool,
    reply: oneshot::Sender<Result<Value, String>>,
}

#[derive(Clone)]
pub struct Phone {
    tx: mpsc::Sender<Call>,
}

impl Phone {
    /// Run a command on the computer. `confirm` = this one needs Face ID / fingerprint (it is signed).
    pub async fn call(&self, cmd: &str, args: Value, confirm: bool) -> Result<Value, String> {
        let (reply, rx) = oneshot::channel();
        self.tx
            .send(Call {
                cmd: cmd.into(),
                args,
                confirm,
                reply,
            })
            .await
            .map_err(|_| "the phone connection has stopped".to_string())?;
        rx.await
            .map_err(|_| "the phone connection has stopped".to_string())?
    }

    /// Start keeping the session alive, on the runtime this is called from. Events (status, computer
    /// events, alerts) arrive on the receiver. Panics outside a runtime: from code that may run
    /// without one (an app's `setup`), use [`Phone::spawn_on`].
    pub fn spawn(
        state: PhoneState,
        token: String,
        signer: Arc<dyn Signer>,
    ) -> (Phone, mpsc::Receiver<PhoneEvent>) {
        Self::spawn_on(&tokio::runtime::Handle::current(), state, token, signer)
    }

    /// Like [`Phone::spawn`], on a runtime you name. Safe to call from any thread.
    pub fn spawn_on(
        rt: &tokio::runtime::Handle,
        state: PhoneState,
        token: String,
        signer: Arc<dyn Signer>,
    ) -> (Phone, mpsc::Receiver<PhoneEvent>) {
        let (tx, rx) = mpsc::channel::<Call>(64);
        let (ev_tx, ev_rx) = mpsc::channel::<PhoneEvent>(256);
        rt.spawn(run(state, token, signer, rx, ev_tx));
        (Phone { tx }, ev_rx)
    }
}

const HANDSHAKE_WITHIN: Duration = Duration::from_secs(10);

async fn emit(ev: &mpsc::Sender<PhoneEvent>, e: PhoneEvent) -> bool {
    ev.send(e).await.is_ok()
}

fn fail_all(pending: &mut HashMap<String, oneshot::Sender<Result<Value, String>>>, why: &str) {
    for (_, r) in pending.drain() {
        let _ = r.send(Err(why.to_string()));
    }
}

/// The encrypted session: send hs1, wait for hs2. `Err("unknown-device")` = the computer does not know us.
async fn handshake(link: &mut Link, dev: &mut Device, state: &PhoneState) -> Result<(), String> {
    dev.reset();
    let m1 = dev.start(None).map_err(|e| e.to_string())?;
    link.send(&Frame::Sealed {
        kind: Kind::Hs1,
        id: "hs".into(),
        host: state.host.clone(),
        from: None,
        to: None,
        body: b64(&m1),
    })
    .await
    .map_err(|e| e.to_string())?;
    tokio::time::timeout(HANDSHAKE_WITHIN, async {
        loop {
            match link.recv().await.map_err(|e| e.to_string())? {
                None => return Err("disconnected".to_string()),
                Some(Frame::Sealed {
                    kind: Kind::Hs2,
                    body,
                    ..
                }) => {
                    return dev
                        .finish(&unb64(&body).map_err(|e| e.to_string())?)
                        .map(|_| ())
                        .map_err(|e| e.to_string());
                }
                Some(Frame::Nack { error, .. }) => return Err(error),
                Some(Frame::Error { message }) => return Err(message),
                Some(_) => {} // presence and the like while we wait
            }
        }
    })
    .await
    .map_err(|_| "the computer did not answer".to_string())?
}

async fn run(
    state: PhoneState,
    token: String,
    signer: Arc<dyn Signer>,
    mut calls: mpsc::Receiver<Call>,
    ev: mpsc::Sender<PhoneEvent>,
) {
    let mut wait = Duration::from_secs(1);
    let mut next_id: u64 = 0;
    loop {
        if !emit(&ev, PhoneEvent::Status(Status::Connecting)).await {
            return;
        }
        let started = std::time::Instant::now();
        let mut dev = match state.device() {
            Ok(d) => d,
            Err(e) => {
                emit(&ev, PhoneEvent::Status(Status::Reconnecting { reason: e })).await;
                return;
            }
        };
        let mut pending: HashMap<String, oneshot::Sender<Result<Value, String>>> = HashMap::new();
        match session(
            &state,
            &token,
            &signer,
            &mut dev,
            &mut calls,
            &ev,
            &mut pending,
            &mut next_id,
        )
        .await
        {
            End::Stop => return,
            End::Unpaired => {
                fail_all(&mut pending, "unknown-device");
                emit(&ev, PhoneEvent::Status(Status::Unpaired)).await;
                // Nothing to retry: the computer must pair this phone again. Calls now fail at once.
                while let Some(c) = calls.recv().await {
                    let _ = c.reply.send(Err("unknown-device".into()));
                }
                return;
            }
            End::Dropped(why) => {
                fail_all(&mut pending, "disconnected");
                if !emit(
                    &ev,
                    PhoneEvent::Status(Status::Reconnecting { reason: why }),
                )
                .await
                {
                    return;
                }
            }
        }
        if started.elapsed() > Duration::from_secs(30) {
            wait = Duration::from_secs(1);
        }
        // Calls made while down fail at once instead of waiting for the wait to end.
        let until = tokio::time::Instant::now() + wait;
        loop {
            tokio::select! {
                _ = tokio::time::sleep_until(until) => break,
                c = calls.recv() => match c { Some(c) => { let _ = c.reply.send(Err("offline".into())); } None => return },
            }
        }
        wait = (wait * 2).min(Duration::from_secs(30));
    }
}

enum End {
    /// The app dropped its handle.
    Stop,
    /// The computer says it does not know this phone.
    Unpaired,
    Dropped(String),
}

#[allow(clippy::too_many_arguments)]
async fn session(
    state: &PhoneState,
    token: &str,
    signer: &Arc<dyn Signer>,
    dev: &mut Device,
    calls: &mut mpsc::Receiver<Call>,
    ev: &mpsc::Sender<PhoneEvent>,
    pending: &mut HashMap<String, oneshot::Sender<Result<Value, String>>>,
    next_id: &mut u64,
) -> End {
    let (mut link, hosts) = match Link::connect(&state.relay, state.hello(token)).await {
        Ok(x) => x,
        Err(e) => return End::Dropped(format!("{e:#}")),
    };
    let mut host_up = hosts.iter().any(|h| h.id == state.host);
    let mut ready = false;
    if host_up {
        match handshake(&mut link, dev, state).await {
            Ok(()) => ready = true,
            Err(e) if e == "unknown-device" => return End::Unpaired,
            Err(e) => return End::Dropped(e),
        }
    }
    emit(
        ev,
        PhoneEvent::Status(if ready {
            Status::Online
        } else {
            Status::HostOffline
        }),
    )
    .await;

    loop {
        tokio::select! {
            c = calls.recv() => {
                let Some(c) = c else { return End::Stop };
                if !ready {
                    let _ = c.reply.send(Err(if host_up { "no-session".into() } else { "host-offline".into() }));
                    continue;
                }
                *next_id += 1;
                let id = format!("r{next_id}");
                // Sealing (and asking the platform to sign) is done before anything is awaited.
                let (sealed, sign_err) = {
                    let sign_err = RefCell::new(None::<String>);
                    let sign = |m: &[u8]| match signer.sign(m) {
                        Ok(s) => s,
                        Err(e) => { *sign_err.borrow_mut() = Some(e); vec![] }
                    };
                    let sealed = dev.seal_req(&id, &c.cmd, &c.args, if c.confirm { Some(&sign) } else { None });
                    (sealed, sign_err.into_inner())
                };
                if let Some(e) = sign_err {
                    let _ = c.reply.send(Err(format!("not confirmed: {e}")));
                    continue;
                }
                match sealed {
                    Ok(ct) => {
                        let f = Frame::Sealed { kind: Kind::Req, id: id.clone(), host: state.host.clone(), from: None, to: None, body: b64(&ct) };
                        if let Err(e) = link.send(&f).await {
                            let _ = c.reply.send(Err("disconnected".into()));
                            return End::Dropped(format!("{e:#}"));
                        }
                        pending.insert(id, c.reply);
                    }
                    Err(e) => { let _ = c.reply.send(Err(e.to_string())); }
                }
            }
            f = link.recv() => {
                let f = match f { Ok(Some(f)) => f, Ok(None) => return End::Dropped("the relay closed the connection".into()), Err(e) => return End::Dropped(format!("{e:#}")) };
                match f {
                    Frame::Sealed { kind: Kind::Res, id, body, .. } => {
                        let r = unb64(&body).map_err(|e| e.to_string()).and_then(|b| dev.open(&b).map_err(|e| e.to_string()));
                        if let Some(reply) = pending.remove(&id) {
                            let _ = reply.send(match r {
                                Ok(Inner::Res { ok: true, result, .. }) => Ok(result),
                                Ok(Inner::Res { error, .. }) => Err(error.unwrap_or_else(|| "failed".into())),
                                Ok(_) => Err("unexpected answer".into()),
                                Err(e) => Err(e),
                            });
                        }
                    }
                    Frame::Sealed { kind: Kind::Evt, body, .. } => {
                        if let Ok(Inner::Evt { name, payload }) = unb64(&body).map_err(|e| e.to_string()).and_then(|b| dev.open(&b).map_err(|e| e.to_string())) {
                            if !emit(ev, PhoneEvent::Evt { name, payload }).await { return End::Stop; }
                        }
                    }
                    Frame::Nack { id, error, .. } => {
                        if let Some(reply) = pending.remove(&id) { let _ = reply.send(Err(error.clone())); }
                        // The computer lost our session (it restarted, or dropped it): set it up again.
                        if ready && (error.starts_with("state:") || error.starts_with("crypto")) {
                            fail_all(pending, &error);
                            match handshake(&mut link, dev, state).await {
                                Ok(()) => ready = true,
                                Err(e) if e == "unknown-device" => return End::Unpaired,
                                Err(e) => return End::Dropped(e),
                            }
                        } else if error == "unknown-device" {
                            return End::Unpaired;
                        }
                    }
                    Frame::Presence { host, online } if host.id == state.host => {
                        host_up = online;
                        ready = false;
                        fail_all(pending, if online { "no-session" } else { "host-offline" });
                        if online {
                            match handshake(&mut link, dev, state).await {
                                Ok(()) => ready = true,
                                Err(e) if e == "unknown-device" => return End::Unpaired,
                                Err(e) => return End::Dropped(e),
                            }
                        }
                        emit(ev, PhoneEvent::Status(if ready { Status::Online } else { Status::HostOffline })).await;
                    }
                    Frame::Alert { host, since, next_task_at, .. } if host.id == state.host => {
                        emit(ev, PhoneEvent::Alert { host, since, next_task_at }).await;
                    }
                    Frame::Error { message } => return End::Dropped(message),
                    _ => {}
                }
            }
        }
    }
}

/// The one-time pairing. Connects, proves the code, then waits (up to two minutes) for the user to
/// say yes on the computer. On success the caller saves `state`.
pub async fn pair(state: &PhoneState, token: &str, code: [u8; 32]) -> Result<(), String> {
    let (mut link, hosts) = Link::connect(&state.relay, state.hello(token))
        .await
        .map_err(|e| format!("{e:#}"))?;
    if !hosts.iter().any(|h| h.id == state.host) {
        return Err("host-offline".into());
    }
    let mut dev = state.device()?;
    let m1 = dev.start(Some(&code)).map_err(|e| e.to_string())?;
    link.send(&Frame::Sealed {
        kind: Kind::Hs1Pair,
        id: "hs".into(),
        host: state.host.clone(),
        from: None,
        to: None,
        body: b64(&m1),
    })
    .await
    .map_err(|e| e.to_string())?;
    wait_sealed(&mut link, Kind::Hs2, "hs", Duration::from_secs(10))
        .await
        .and_then(|b| {
            dev.finish(&b)
                .map(|_| ())
                .map_err(|e| format!("crypto: {e} (wrong or used code?)"))
        })?;
    let ct = dev.seal(&Inner::PairConfirm).map_err(|e| e.to_string())?;
    link.send(&Frame::Sealed {
        kind: Kind::Req,
        id: "pair".into(),
        host: state.host.clone(),
        from: None,
        to: None,
        body: b64(&ct),
    })
    .await
    .map_err(|e| e.to_string())?;
    let body = wait_sealed(&mut link, Kind::Res, "pair", Duration::from_secs(120)).await?;
    match dev.open(&body).map_err(|e| e.to_string())? {
        Inner::PairResult { ok: true, .. } => Ok(()),
        Inner::PairResult { error, .. } => Err(error.unwrap_or_else(|| "declined".into())),
        _ => Err("unexpected answer".into()),
    }
}

async fn wait_sealed(
    link: &mut Link,
    kind: Kind,
    id: &str,
    within: Duration,
) -> Result<Vec<u8>, String> {
    tokio::time::timeout(within, async {
        loop {
            match link.recv().await.map_err(|e| e.to_string())? {
                None => return Err("disconnected".to_string()),
                Some(Frame::Sealed {
                    kind: k,
                    id: i,
                    body,
                    ..
                }) if k == kind && i == id => return unb64(&body).map_err(|e| e.to_string()),
                Some(Frame::Nack { id: i, error, .. }) if i == id => return Err(error),
                Some(Frame::Error { message }) => return Err(message),
                Some(_) => {}
            }
        }
    })
    .await
    .map_err(|_| "timed out".to_string())?
}
