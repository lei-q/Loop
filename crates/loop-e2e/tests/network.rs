//! A computer and a phone through a real relay over real WebSockets: pairing, commands, a
//! biometric confirmation, revocation.

use loop_e2e::device::Device;
use loop_e2e::driver::{Action, HostDriver};
use loop_e2e::host::{Host, Registry};
use loop_e2e::softkey::SoftKey;
use loop_e2e::{Inner, KeyPair, PairingLink, b64, unb64};
use loop_protocol::client::{Hello, Link};
use loop_protocol::{Frame, Kind, Role};
use loop_relay::server::{Config, serve};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

const TOKEN: &str = "secret";

async fn relay() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    tokio::spawn(serve(listener, Config::new(TOKEN)));
    url
}

fn hello(role: Role, id: &str) -> Hello {
    Hello {
        role,
        account: "acct".into(),
        id: id.into(),
        name: format!("name-{id}"),
        token: TOKEN.into(),
    }
}

/// The fake computer: pairs whoever asks (the "user" always says yes) and answers two commands.
/// Returns the shared driver so the test can revoke or inspect.
async fn start_host(url: &str) -> (Arc<Mutex<HostDriver>>, PairingLink) {
    let keys = KeyPair::generate();
    let mut driver = HostDriver::new(
        Host::new(keys.clone(), "我的 Mac", Registry::default()),
        "mac",
    );
    let code = driver.host.offer(now());
    let link_info = PairingLink {
        relay: url.into(),
        account: "acct".into(),
        host: "mac".into(),
        name: "我的 Mac".into(),
        key: b64(&keys.public),
        code: b64(&code),
    };
    let driver = Arc::new(Mutex::new(driver));
    let (mut link, _) = Link::connect(url, hello(Role::Host, "mac")).await.unwrap();
    let d = driver.clone();
    tokio::spawn(async move {
        while let Ok(Some(f)) = link.recv().await {
            let actions = d.lock().unwrap().on_frame(f, now());
            for a in actions {
                let out: Vec<Frame> = match a {
                    Action::Send(f) => vec![f],
                    Action::PairRequest(p) => d
                        .lock()
                        .unwrap()
                        .approve(&p.from, now())
                        .map(|(_, f)| vec![f])
                        .unwrap_or_default(),
                    Action::Left { .. } => vec![],
                    Action::Run {
                        conn,
                        id,
                        device,
                        cmd,
                        args,
                        confirmed,
                    } => {
                        let result = match cmd.as_str() {
                            "loop_today" => Ok(
                                json!({ "sentence": "4 个号", "asked_by": device.name, "args": args }),
                            ),
                            "loop_send_draft" if confirmed => Ok(json!("sent")),
                            "loop_send_draft" => {
                                Err("confirm-required:loop_send_draft".to_string())
                            }
                            _ => Err("unavailable".to_string()),
                        };
                        d.lock()
                            .unwrap()
                            .reply(&conn, &id, result)
                            .into_iter()
                            .collect()
                    }
                };
                for f in out {
                    link.send(&f).await.unwrap();
                }
            }
        }
    });
    (driver, link_info)
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

struct Phone {
    link: Link,
    dev: Device,
    key: SoftKey,
    next: u32,
}

impl Phone {
    fn new(host_pub: [u8; 32], link: Link) -> Phone {
        let (key, _) = SoftKey::generate();
        Phone {
            dev: Device::new(KeyPair::generate(), host_pub, "小林的 iPhone", key.public()),
            link,
            key,
            next: 0,
        }
    }

    async fn frame(&mut self) -> Frame {
        tokio::time::timeout(Duration::from_secs(5), self.link.recv())
            .await
            .expect("a frame in time")
            .unwrap()
            .expect("connected")
    }

    /// Handshake (with the code for a pairing) and return the body of the host's reply.
    async fn handshake(&mut self, code: Option<[u8; 32]>) -> Result<(), String> {
        let m1 = self.dev.start(code.as_ref()).map_err(|e| e.to_string())?;
        let kind = if code.is_some() {
            Kind::Hs1Pair
        } else {
            Kind::Hs1
        };
        self.link
            .send(&Frame::Sealed {
                kind,
                id: "hs".into(),
                host: "mac".into(),
                from: None,
                to: None,
                body: b64(&m1),
            })
            .await
            .unwrap();
        loop {
            match self.frame().await {
                Frame::Sealed {
                    kind: Kind::Hs2,
                    body,
                    ..
                } => {
                    return self
                        .dev
                        .finish(&unb64(&body).unwrap())
                        .map(|_| ())
                        .map_err(|e| e.to_string());
                }
                Frame::Nack { error, .. } => return Err(error),
                _ => {}
            }
        }
    }

    async fn ask(&mut self, id: &str, inner_seal: Vec<u8>) -> Result<Inner, String> {
        self.link
            .send(&Frame::Sealed {
                kind: Kind::Req,
                id: id.into(),
                host: "mac".into(),
                from: None,
                to: None,
                body: b64(&inner_seal),
            })
            .await
            .unwrap();
        loop {
            match self.frame().await {
                Frame::Sealed {
                    kind: Kind::Res,
                    id: rid,
                    body,
                    ..
                } if rid == id => {
                    return self
                        .dev
                        .open(&unb64(&body).unwrap())
                        .map_err(|e| e.to_string());
                }
                Frame::Nack { id: rid, error, .. } if rid == id => return Err(error),
                _ => {}
            }
        }
    }

    async fn call(&mut self, cmd: &str, args: Value, confirm: bool) -> Result<Value, String> {
        self.next += 1;
        let id = format!("r{}", self.next);

        let key = &self.key;
        let sign = |m: &[u8]| key.sign(m);
        let ct = self
            .dev
            .seal_req(&id, cmd, &args, if confirm { Some(&sign) } else { None })
            .map_err(|e| e.to_string())?;
        match self.ask(&id, ct).await? {
            Inner::Res {
                ok: true, result, ..
            } => Ok(result),
            Inner::Res { error, .. } => Err(error.unwrap_or_default()),
            i => Err(format!("unexpected {i:?}")),
        }
    }
}

async fn pair_phone(url: &str, info: &PairingLink) -> Phone {
    let (link, hosts) = Link::connect(url, hello(Role::Device, "phone"))
        .await
        .unwrap();
    assert_eq!(hosts.len(), 1);
    let mut p = Phone::new(info.host_key().unwrap(), link);
    p.handshake(Some(info.code_bytes().unwrap())).await.unwrap();
    // The first message proves the code; the (fake) user approves; the result comes back.
    let ct = p.dev.seal(&Inner::PairConfirm).unwrap();
    assert_eq!(
        p.ask("pc", ct).await.unwrap(),
        Inner::PairResult {
            ok: true,
            error: None
        }
    );
    p
}

#[tokio::test]
async fn pair_over_the_relay_then_run_commands_with_and_without_confirmation() {
    let url = relay().await;
    let (driver, info) = start_host(&url).await;
    let mut phone = pair_phone(&url, &info).await;
    assert_eq!(driver.lock().unwrap().host.registry().devices.len(), 1);

    let r = phone
        .call("loop_today", json!({ "a": 1 }), false)
        .await
        .unwrap();
    assert_eq!(
        (
            r["sentence"].as_str(),
            r["asked_by"].as_str(),
            r["args"]["a"].as_i64()
        ),
        (Some("4 个号"), Some("小林的 iPhone"), Some(1))
    );

    // A command that needs the biometric proof: without it the host refuses, with it it runs.
    assert_eq!(
        phone
            .call("loop_send_draft", json!({ "id": "d" }), false)
            .await,
        Err("confirm-required:loop_send_draft".into())
    );
    assert_eq!(
        phone
            .call("loop_send_draft", json!({ "id": "d" }), true)
            .await,
        Ok(json!("sent"))
    );
}

#[tokio::test]
async fn a_phone_that_never_paired_is_turned_away_and_so_is_one_that_was_revoked() {
    let url = relay().await;
    let (driver, info) = start_host(&url).await;

    // Never paired: the session handshake is refused.
    let (link, _) = Link::connect(&url, hello(Role::Device, "stranger"))
        .await
        .unwrap();
    let mut stranger = Phone::new(info.host_key().unwrap(), link);
    assert_eq!(stranger.handshake(None).await, Err("unknown-device".into()));

    // Paired, then revoked: a later session is refused, the open one stops working.
    let mut phone = pair_phone(&url, &info).await;
    assert!(phone.call("loop_today", json!(null), false).await.is_ok());
    let id = driver.lock().unwrap().host.registry().devices[0].id.clone();
    assert!(driver.lock().unwrap().host.revoke(&id));
    let err = phone
        .call("loop_today", json!(null), false)
        .await
        .unwrap_err();
    assert!(err.contains("no session"), "{err}");
    phone.dev.reset();
    assert_eq!(phone.handshake(None).await, Err("unknown-device".into()));
}

#[tokio::test]
async fn the_wrong_pairing_code_never_reaches_the_user() {
    let url = relay().await;
    let (driver, info) = start_host(&url).await;
    let (link, _) = Link::connect(&url, hello(Role::Device, "phone"))
        .await
        .unwrap();
    let mut p = Phone::new(info.host_key().unwrap(), link);
    let err = p.handshake(Some([9u8; 32])).await.unwrap_err();
    assert!(err.starts_with("crypto"), "{err}");
    assert!(driver.lock().unwrap().host.registry().devices.is_empty());
    assert!(driver.lock().unwrap().host.pending(now()).is_empty());
}

#[tokio::test]
async fn the_host_pushes_events_sealed_for_each_phone() {
    let url = relay().await;
    let (driver, info) = start_host(&url).await;
    let mut phone = pair_phone(&url, &info).await;
    // Something happens on the computer; the driver seals one frame per live phone.
    let frames = driver
        .lock()
        .unwrap()
        .events("takeover", &json!({ "phoneId": "a" }));
    assert_eq!(frames.len(), 1);
    // Send it through the relay from a second host connection? The host task owns its link; instead
    // prove the sealed frame decrypts for the phone: it goes straight to the phone's Device.
    let Frame::Sealed { body, to, .. } = &frames[0] else {
        panic!()
    };
    assert_eq!(to.as_deref(), Some("phone"));
    match phone.dev.open(&unb64(body).unwrap()).unwrap() {
        Inner::Evt { name, payload } => assert_eq!(
            (name.as_str(), payload["phoneId"].as_str()),
            ("takeover", Some("a"))
        ),
        i => panic!("{i:?}"),
    }
}
