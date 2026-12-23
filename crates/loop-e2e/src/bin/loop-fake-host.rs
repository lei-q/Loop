//! A stand-in for the computer, for trying the phone app without the desktop app (development only).
//!
//!   loop-fake-host --relay ws://127.0.0.1:7878 --token <t> --account me --qr /tmp/pair.svg
//!
//! It joins the relay as a host, prints a pairing link and writes it as a QR code (SVG), approves every
//! phone that scans it, and answers a few commands with canned data. The pairing code stays valid for a
//! day, so the picture can be printed or put in front of an emulator's camera.

use anyhow::{Context, Result};
use loop_e2e::driver::{Action, HostDriver};
use loop_e2e::host::{Host, OFFER_MS, Registry};
use loop_e2e::{KeyPair, PairingLink, b64};
use loop_protocol::Role;
use loop_protocol::client::{Hello, Link};
use serde_json::json;

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let relay = flag(&args, "--relay").unwrap_or_else(|| "ws://127.0.0.1:7878".into());
    let token = flag(&args, "--token")
        .or_else(|| std::env::var("LOOP_RELAY_TOKEN").ok())
        .context("give --token")?;
    let account = flag(&args, "--account").context("give --account")?;
    let host_id = flag(&args, "--host-id").unwrap_or_else(|| "host-fake".into());
    let name = flag(&args, "--name").unwrap_or_else(|| "模拟电脑".into());

    let keys = KeyPair::generate();
    let mut driver = HostDriver::new(
        Host::new(keys.clone(), name.clone(), Registry::default()),
        host_id.clone(),
    );
    // Valid for a day: `offer` counts from the time it is given.
    let code = driver.host.offer(now() + 24 * 3_600_000 - OFFER_MS);
    let link = PairingLink {
        relay: relay.clone(),
        account: account.clone(),
        host: host_id.clone(),
        name: name.clone(),
        key: b64(&keys.public),
        code: b64(&code),
    }
    .encode();
    println!("{link}");
    if let Some(path) = flag(&args, "--qr") {
        let svg = qrcode::QrCode::new(link.as_bytes())?
            .render::<qrcode::render::svg::Color>()
            .min_dimensions(600, 600)
            .quiet_zone(true)
            .build();
        std::fs::write(&path, svg)?;
        eprintln!("QR code written to {path}");
    }

    let (mut link_io, _) = Link::connect(
        &relay,
        Hello {
            role: Role::Host,
            account,
            id: host_id,
            name,
            token,
        },
    )
    .await?;
    eprintln!("fake host online; waiting for a phone to scan");
    while let Some(f) = link_io.recv().await? {
        for a in driver.on_frame(f, now()) {
            let out = match a {
                Action::Send(f) => vec![f],
                Action::PairRequest(p) => {
                    eprintln!("approving {}", p.name);
                    driver
                        .approve(&p.from, now())
                        .map(|(_, f)| vec![f])
                        .unwrap_or_default()
                }
                Action::Run {
                    conn,
                    id,
                    device,
                    cmd,
                    ..
                } => {
                    eprintln!("{} ran {cmd}", device.name);
                    let r = match cmd.as_str() {
                        "loop_today" => Ok(
                            json!({ "sentence": "这是模拟电脑：扫码配对成功了。", "asks": [], "drafts": [], "accounts": [], "recent": [], "updatedAt": now() }),
                        ),
                        "loop_threads"
                        | "loop_phones"
                        | "loop_takeover_holders"
                        | "loop_errands" => Ok(json!([])),
                        _ => Err("unavailable".to_string()),
                    };
                    driver.reply(&conn, &id, r).into_iter().collect()
                }
                Action::Left { .. } => vec![],
            };
            for f in out {
                link_io.send(&f).await?;
            }
        }
    }
    Ok(())
}
