//! A relay with no shared token: a computer makes up its account and token, a phone joins with the
//! account alone, and nobody else can speak for the computer.

use loop_protocol::Role;
use loop_protocol::client::{Hello, Link};
use loop_relay::server::{Config, serve};
use tokio::net::TcpListener;

const ACCT: &str = "acct-0123456789abcdef01234567";
const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef";

fn hello(role: Role, account: &str, token: &str) -> Hello {
    Hello {
        role,
        account: account.into(),
        id: format!("{role:?}"),
        name: "n".into(),
        token: token.into(),
    }
}

async fn relay() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    tokio::spawn(serve(listener, Config::per_account(None)));
    url
}

async fn refused(url: &str, h: Hello) -> String {
    format!(
        "{:#}",
        Link::connect(url, h)
            .await
            .err()
            .expect("the relay refuses")
    )
}

#[tokio::test]
async fn a_computer_makes_its_account_and_its_phone_joins_with_the_name_alone() {
    let url = relay().await;
    let _host = Link::connect(&url, hello(Role::Host, ACCT, TOKEN))
        .await
        .unwrap();
    let (_phone, hosts) = Link::connect(&url, hello(Role::Device, ACCT, ""))
        .await
        .unwrap();
    assert_eq!(hosts.len(), 1, "the phone sees the computer");
}

#[tokio::test]
async fn nobody_else_can_speak_for_the_computer_or_make_a_phone_account_up() {
    let url = relay().await;
    let _host = Link::connect(&url, hello(Role::Host, ACCT, TOKEN))
        .await
        .unwrap();
    assert!(
        refused(
            &url,
            hello(Role::Host, ACCT, "an-impostor-token-an-impostor-token")
        )
        .await
        .contains("bad token")
    );
    assert!(
        refused(
            &url,
            hello(Role::Device, "acct-never-registered-0000000", "")
        )
        .await
        .contains("unknown account")
    );
    assert!(
        refused(&url, hello(Role::Host, "short", TOKEN))
            .await
            .contains("too short")
    );
}
