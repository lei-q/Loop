//! A fake host and a fake phone through a real relay over real WebSockets.

use loop_proto::client::{Hello, Link};
use loop_proto::{Frame, Role};
use loop_relay::server::{Config, serve};
use serde_json::json;
use std::time::Duration;
use tokio::net::TcpListener;

async fn start() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    tokio::spawn(serve(listener, Config { token: "secret".into() }));
    url
}

fn hello(role: Role, account: &str, id: &str, token: &str) -> Hello {
    Hello { role, account: account.into(), id: id.into(), name: format!("name-{id}"), token: token.into() }
}

async fn next(l: &mut Link) -> Frame {
    tokio::time::timeout(Duration::from_secs(5), l.recv()).await.expect("a frame in time").unwrap().expect("still connected")
}

#[tokio::test]
async fn a_phone_runs_a_command_on_the_host_through_the_relay() {
    let url = start().await;
    let (mut host, _) = Link::connect(&url, hello(Role::Host, "acct", "mac", "secret")).await.unwrap();
    let (mut phone, hosts) = Link::connect(&url, hello(Role::Device, "acct", "phone", "secret")).await.unwrap();
    assert_eq!(hosts.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(), vec!["mac"], "the phone is told the host is online");

    phone.send(&Frame::Req { id: "1".into(), host: "mac".into(), cmd: "loop_today".into(), args: json!({ "x": 1 }), from: None }).await.unwrap();
    match next(&mut host).await {
        Frame::Req { id, cmd, args, from, .. } => {
            assert_eq!((cmd.as_str(), args["x"].as_i64()), ("loop_today", Some(1)));
            assert_eq!(from.unwrap().id, "phone");
            host.send(&Frame::ok(id, json!({ "sentence": "4 个号" }))).await.unwrap();
        }
        f => panic!("{f:?}"),
    }
    assert_eq!(next(&mut phone).await, Frame::ok("1", json!({ "sentence": "4 个号" })));

    // The host speaks: everyone listening hears it.
    host.send(&Frame::Evt { name: "changed".into(), payload: json!([]), to: None }).await.unwrap();
    assert_eq!(next(&mut phone).await, Frame::Evt { name: "changed".into(), payload: json!([]), to: None });
}

#[tokio::test]
async fn a_wrong_token_or_protocol_is_refused() {
    let url = start().await;
    let err = Link::connect(&url, hello(Role::Device, "acct", "phone", "nope")).await.err().expect("refused");
    assert!(format!("{err:#}").contains("bad token"), "{err:#}");
}

#[tokio::test]
async fn closing_the_host_fails_what_the_phone_was_waiting_for() {
    let url = start().await;
    let (host, _) = Link::connect(&url, hello(Role::Host, "acct", "mac", "secret")).await.unwrap();
    let (mut phone, _) = Link::connect(&url, hello(Role::Device, "acct", "phone", "secret")).await.unwrap();
    phone.send(&Frame::Req { id: "7".into(), host: "mac".into(), cmd: "loop_today".into(), args: serde_json::Value::Null, from: None }).await.unwrap();
    // Give the relay a moment to route it, then the host goes away without answering.
    tokio::time::sleep(Duration::from_millis(100)).await;
    drop(host);
    let mut got = vec![];
    for _ in 0..2 {
        got.push(next(&mut phone).await);
    }
    assert!(got.contains(&Frame::fail("7", "host-offline")), "{got:?}");
    assert!(got.iter().any(|f| matches!(f, Frame::Presence { online: false, .. })), "{got:?}");
}

#[tokio::test]
async fn a_phone_that_forges_host_events_is_cut_off() {
    let url = start().await;
    let (mut phone, _) = Link::connect(&url, hello(Role::Device, "acct", "phone", "secret")).await.unwrap();
    phone.send(&Frame::Evt { name: "changed".into(), payload: json!([]), to: None }).await.unwrap();
    assert!(matches!(next(&mut phone).await, Frame::Error { .. }));
    assert!(tokio::time::timeout(Duration::from_secs(5), phone.recv()).await.unwrap().unwrap().is_none(), "then the relay closes it");
}
