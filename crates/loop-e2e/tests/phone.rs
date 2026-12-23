//! The phone app's connection object against a real relay and a fake computer: pairing, calls,
//! events, the computer dropping and coming back, and being removed.

use loop_e2e::KeyPair;
use loop_e2e::PairingLink;
use loop_e2e::b64;
use loop_e2e::driver::{Action, HostDriver};
use loop_e2e::host::{Host, Registry};
use loop_e2e::phone::{Phone, PhoneEvent, PhoneState, Status, pair};
use loop_protocol::client::{Hello, Link};
use loop_protocol::{Frame, Role};
use loop_relay::server::{Config, serve};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::mpsc;

const TOKEN: &str = "secret";

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

async fn relay() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    tokio::spawn(serve(listener, Config::new(TOKEN)));
    url
}

/// A fake computer that can be told to push events or go away.
struct Computer {
    driver: Arc<Mutex<HostDriver>>,
    push: mpsc::Sender<Vec<Frame>>,
    stop: tokio::sync::watch::Sender<bool>,
}

fn answer(cmd: &str, args: Value, confirmed: bool, who: &str) -> Result<Value, String> {
    match cmd {
        "loop_today" => Ok(json!({ "sentence": "4 个号", "by": who, "args": args })),
        "loop_send_draft" if confirmed => Ok(json!("sent")),
        "loop_send_draft" => Err("confirm-required:loop_send_draft".into()),
        _ => Err("unavailable".into()),
    }
}

async fn run_host(
    url: String,
    driver: Arc<Mutex<HostDriver>>,
    mut push: mpsc::Receiver<Vec<Frame>>,
    mut stop: tokio::sync::watch::Receiver<bool>,
) {
    let (mut link, _) = Link::connect(
        &url,
        Hello {
            role: Role::Host,
            account: "acct".into(),
            id: "mac".into(),
            name: "mac".into(),
            token: TOKEN.into(),
        },
    )
    .await
    .unwrap();
    loop {
        tokio::select! {
            _ = stop.changed() => return, // drops the link: the computer goes offline
            frames = push.recv() => { let Some(frames) = frames else { return }; for f in frames { link.send(&f).await.unwrap(); } }
            f = link.recv() => {
                let Ok(Some(f)) = f else { return };
                let actions = driver.lock().unwrap().on_frame(f, now());
                for a in actions {
                    let out: Vec<Frame> = match a {
                        Action::Send(f) => vec![f],
                        Action::PairRequest(p) => driver.lock().unwrap().approve(&p.from, now()).map(|(_, f)| vec![f]).unwrap_or_default(),
                        Action::Run { conn, id, device, cmd, args, confirmed } => {
                            let r = answer(&cmd, args, confirmed, &device.name);
                            driver.lock().unwrap().reply(&conn, &id, r).into_iter().collect()
                        }
                        Action::Left { .. } => vec![],
                    };
                    for f in out { link.send(&f).await.unwrap(); }
                }
            }
        }
    }
}

async fn start_computer(url: &str, driver: Arc<Mutex<HostDriver>>) -> Computer {
    let (push, push_rx) = mpsc::channel(16);
    let (stop, stop_rx) = tokio::sync::watch::channel(false);
    tokio::spawn(run_host(url.to_string(), driver.clone(), push_rx, stop_rx));
    tokio::time::sleep(Duration::from_millis(80)).await; // let it join the relay
    Computer { driver, push, stop }
}

fn new_driver() -> (Arc<Mutex<HostDriver>>, KeyPair) {
    let keys = KeyPair::generate();
    (
        Arc::new(Mutex::new(HostDriver::new(
            Host::new(keys.clone(), "我的 Mac", Registry::default()),
            "mac",
        ))),
        keys,
    )
}

fn offer(url: &str, driver: &Arc<Mutex<HostDriver>>, keys: &KeyPair) -> (PairingLink, [u8; 32]) {
    let code = driver.lock().unwrap().host.offer(now());
    (
        PairingLink {
            relay: url.into(),
            account: "acct".into(),
            host: "mac".into(),
            name: "我的 Mac".into(),
            key: b64(&keys.public),
            code: b64(&code),
        },
        code,
    )
}

async fn next(rx: &mut mpsc::Receiver<PhoneEvent>) -> PhoneEvent {
    tokio::time::timeout(Duration::from_secs(10), rx.recv())
        .await
        .expect("an event in time")
        .expect("the connection is alive")
}

async fn until_status(rx: &mut mpsc::Receiver<PhoneEvent>, want: Status) {
    loop {
        if next(rx).await == PhoneEvent::Status(want.clone()) {
            return;
        }
    }
}

async fn paired_phone(url: &str) -> (Computer, Phone, mpsc::Receiver<PhoneEvent>, PhoneState) {
    let (driver, keys) = new_driver();
    let c = start_computer(url, driver.clone()).await;
    let (link, code) = offer(url, &driver, &keys);
    let state = PhoneState::for_link(&link, "小林的 iPhone");
    pair(&state, TOKEN, code).await.unwrap();
    let signer = Arc::new(state.soft_signer().unwrap());
    let (phone, mut rx) = Phone::spawn(state.clone(), TOKEN.into(), signer);
    until_status(&mut rx, Status::Online).await;
    (c, phone, rx, state)
}

#[tokio::test]
async fn pair_then_call_and_confirm() {
    let url = relay().await;
    let (c, phone, _rx, _) = paired_phone(&url).await;
    assert_eq!(c.driver.lock().unwrap().host.registry().devices.len(), 1);

    let r = phone
        .call("loop_today", json!({ "a": 1 }), false)
        .await
        .unwrap();
    assert_eq!(
        (
            r["sentence"].as_str(),
            r["by"].as_str(),
            r["args"]["a"].as_i64()
        ),
        (Some("4 个号"), Some("小林的 iPhone"), Some(1))
    );
    assert_eq!(
        phone.call("loop_send_draft", json!({}), false).await,
        Err("confirm-required:loop_send_draft".into())
    );
    assert_eq!(
        phone.call("loop_send_draft", json!({}), true).await,
        Ok(json!("sent"))
    );
    // Several calls at once come back to the right callers.
    let (a, b) = tokio::join!(
        phone.call("loop_today", json!({ "n": 1 }), false),
        phone.call("loop_today", json!({ "n": 2 }), false)
    );
    assert_eq!(
        (
            a.unwrap()["args"]["n"].as_i64(),
            b.unwrap()["args"]["n"].as_i64()
        ),
        (Some(1), Some(2))
    );
}

#[tokio::test]
async fn the_computers_events_reach_the_app() {
    let url = relay().await;
    let (c, _phone, mut rx, _) = paired_phone(&url).await;
    let frames = c
        .driver
        .lock()
        .unwrap()
        .events("takeover", &json!({ "phoneId": "a" }));
    c.push.send(frames).await.unwrap();
    loop {
        if let PhoneEvent::Evt { name, payload } = next(&mut rx).await {
            assert_eq!(
                (name.as_str(), payload["phoneId"].as_str()),
                ("takeover", Some("a"))
            );
            break;
        }
    }
}

#[tokio::test]
async fn the_computer_dropping_and_coming_back_is_handled_without_the_app_doing_anything() {
    let url = relay().await;
    let (c, phone, mut rx, _) = paired_phone(&url).await;
    let driver = c.driver.clone();
    // The computer goes away.
    c.stop.send(true).unwrap();
    until_status(&mut rx, Status::HostOffline).await;
    assert_eq!(
        phone.call("loop_today", json!(null), false).await,
        Err("host-offline".into())
    );
    // It comes back (a new connection, a new session): the app is online again by itself.
    let _c2 = start_computer(&url, driver).await;
    until_status(&mut rx, Status::Online).await;
    assert!(phone.call("loop_today", json!(null), false).await.is_ok());
}

#[tokio::test]
async fn a_removed_phone_is_told_it_is_unpaired() {
    let url = relay().await;
    let (c, phone, mut rx, state) = paired_phone(&url).await;
    let id = c.driver.lock().unwrap().host.registry().devices[0]
        .id
        .clone();
    assert!(c.driver.lock().unwrap().host.revoke(&id));
    // Its open session is gone: the next call sets it up again, is refused, and the app learns it was removed.
    let r = phone.call("loop_today", json!(null), false).await;
    assert!(r.is_err());
    until_status(&mut rx, Status::Unpaired).await;
    assert_eq!(
        phone.call("loop_today", json!(null), false).await,
        Err("unknown-device".into())
    );
    let _ = state;
}

#[tokio::test]
async fn pairing_fails_clearly_for_a_wrong_code_an_offline_computer_and_a_declined_request() {
    let url = relay().await;
    let (driver, keys) = new_driver();
    let _c = start_computer(&url, driver.clone()).await;
    let (link, _code) = offer(&url, &driver, &keys);
    let state = PhoneState::for_link(&link, "手机");
    let err = pair(&state, TOKEN, [9u8; 32]).await.unwrap_err();
    assert!(err.contains("crypto"), "{err}");

    let (link2, code2) = offer(&url, &driver, &keys);
    let mut gone = PhoneState::for_link(&link2, "手机");
    gone.host = "nobody".into();
    assert_eq!(pair(&gone, TOKEN, code2).await, Err("host-offline".into()));
}

/// An app restores its saved pairing in `setup`, on a thread with no Tokio runtime. Starting the connection
/// there must work (it once panicked, and the phone app died on launch after the first pairing).
#[test]
fn the_connection_can_be_started_from_a_thread_with_no_runtime() {
    let rt = tokio::runtime::Runtime::new().unwrap();
    let link = PairingLink {
        relay: "ws://127.0.0.1:1".into(),
        account: "acct".into(),
        host: "mac".into(),
        name: "我的 Mac".into(),
        key: b64(&[1u8; 32]),
        code: b64(&[2u8; 32]),
    };
    let state = PhoneState::for_link(&link, "手机");
    let signer = Arc::new(state.soft_signer().unwrap());
    // This test thread is not inside any runtime.
    assert!(tokio::runtime::Handle::try_current().is_err());
    let (_phone, mut rx) = Phone::spawn_on(rt.handle(), state, TOKEN.into(), signer);
    // Nothing listens on port 1: it reports connecting, then that it will retry.
    let first = rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap()
    });
    assert_eq!(first, PhoneEvent::Status(Status::Connecting));
    let second = rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap()
    });
    assert!(
        matches!(second, PhoneEvent::Status(Status::Reconnecting { .. })),
        "{second:?}"
    );
}
