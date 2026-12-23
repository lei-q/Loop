//! A computer drops with work coming: the phone that is connected is told, once, and so is the notifier.

use loop_protocol::client::{Hello, Link};
use loop_protocol::{Frame, Role};
use loop_relay::server::{Config, Notifier, serve};
use loop_relay::{Alert, AlertPolicy};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;

struct Collect(Mutex<Vec<Alert>>);
impl Notifier for Collect {
    fn notify(&self, a: &Alert) {
        self.0.lock().unwrap().push(a.clone());
    }
}

fn hello(role: Role, id: &str) -> Hello {
    Hello {
        role,
        account: "acct".into(),
        id: id.into(),
        name: format!("name-{id}"),
        token: "t".into(),
    }
}

#[tokio::test]
async fn the_phone_and_the_notifier_hear_about_an_offline_computer_once() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Collect(Mutex::new(vec![])));
    let mut cfg = Config::new("t");
    cfg.policy = AlertPolicy {
        offline_after: 150,
        horizon: 3_600_000,
        forget_after: 86_400_000,
    };
    cfg.tick = Duration::from_millis(30);
    cfg.notifier = seen.clone();
    tokio::spawn(serve(listener, cfg));

    let (mut host, _) = Link::connect(&url, hello(Role::Host, "mac")).await.unwrap();
    let (mut phone, _) = Link::connect(&url, hello(Role::Device, "phone"))
        .await
        .unwrap();
    let soon = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
        + 60_000;
    host.send(&Frame::Status {
        next_task_at: Some(soon),
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await; // let the relay take it in
    drop(host);

    // The phone hears that the host went offline, then the alert.
    let mut alert = None;
    for _ in 0..4 {
        let f = tokio::time::timeout(Duration::from_secs(5), phone.recv())
            .await
            .expect("a frame in time")
            .unwrap()
            .unwrap();
        if let Frame::Alert {
            kind,
            host,
            next_task_at,
            ..
        } = f
        {
            alert = Some((kind, host.id, next_task_at));
            break;
        }
    }
    assert_eq!(
        alert,
        Some(("host-offline".to_string(), "mac".to_string(), Some(soon)))
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        seen.0.lock().unwrap().len(),
        1,
        "reported once, not on every tick"
    );
}
