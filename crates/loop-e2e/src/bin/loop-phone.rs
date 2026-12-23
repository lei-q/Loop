//! A command-line phone, for trying the whole path by hand (the real phone app does the same in Rust
//! behind its UI; its confirmation key is in the hardware, this one is a file).
//!
//!   loop-phone pair 'loop://pair/…' --token <relay token>     scan the QR (paste its text), wait for 允许
//!   loop-phone call loop_today [json] --token <t>             run a command
//!   loop-phone call loop_send_draft '{"id":"…"}' --confirm --token <t>
//!
//! State is kept in ~/.loop-phone.json (override with --state).

use anyhow::{Context, Result, bail};
use loop_e2e::device::Device;
use loop_e2e::softkey::SoftKey;
use loop_e2e::{Inner, KeyPair, PairingLink, b64, unb64};
use loop_protocol::client::{Hello, Link};
use loop_protocol::{Frame, Kind, Role};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

#[derive(Serialize, Deserialize)]
struct State {
    keys: KeyPair,
    confirm_pkcs8: String,
    relay: String,
    account: String,
    host: String,
    host_key: String,
    device_id: String,
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1).cloned())
}

fn state_path(args: &[String]) -> std::path::PathBuf {
    flag(args, "--state").map(Into::into).unwrap_or_else(|| {
        std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".loop-phone.json")
    })
}

async fn wait_for(link: &mut Link, kind: Kind, id: &str) -> Result<Vec<u8>> {
    tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            match link
                .recv()
                .await?
                .context("the relay closed the connection")?
            {
                Frame::Sealed {
                    kind: k,
                    id: i,
                    body,
                    ..
                } if k == kind && i == id => return Ok(unb64(&body)?),
                Frame::Nack { id: i, error, .. } if i == id => bail!("refused: {error}"),
                _ => {}
            }
        }
    })
    .await
    .context("timed out")?
}

async fn send(link: &mut Link, kind: Kind, id: &str, host: &str, body: &[u8]) -> Result<()> {
    link.send(&Frame::Sealed {
        kind,
        id: id.into(),
        host: host.into(),
        from: None,
        to: None,
        body: b64(body),
    })
    .await
}

fn device_of(st: &State, name: &str) -> Result<Device> {
    let key = SoftKey::from_pkcs8(&unb64(&st.confirm_pkcs8)?).context("bad confirmation key")?;
    let host_key: [u8; 32] = unb64(&st.host_key)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("bad host key"))?;
    Ok(Device::new(st.keys.clone(), host_key, name, key.public()))
}

async fn connect(st: &State, token: &str) -> Result<Link> {
    let (link, hosts) = Link::connect(
        &st.relay,
        Hello {
            role: Role::Device,
            account: st.account.clone(),
            id: st.device_id.clone(),
            name: "loop-phone".into(),
            token: token.into(),
        },
    )
    .await?;
    if !hosts.iter().any(|h| h.id == st.host) {
        bail!("the computer ({}) is not online at the relay", st.host);
    }
    Ok(link)
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let token = flag(&args, "--token")
        .or_else(|| std::env::var("LOOP_RELAY_TOKEN").ok())
        .context("give --token <relay token> (or LOOP_RELAY_TOKEN)")?;
    let path = state_path(&args);
    // Positional words: skip each --flag and the word after it (but --confirm takes none).
    let mut pos: Vec<&String> = vec![];
    let mut it = args.iter().skip(1);
    while let Some(a) = it.next() {
        if a == "--confirm" {
        } else if a.starts_with("--") {
            it.next();
        } else {
            pos.push(a);
        }
    }
    match args.first().map(String::as_str) {
        Some("pair") => {
            let info = PairingLink::parse(
                pos.first()
                    .context("paste the pairing text (loop://pair/…)")?,
            )?;
            let (_, pkcs8) = SoftKey::generate();
            let st = State {
                keys: KeyPair::generate(),
                confirm_pkcs8: b64(&pkcs8),
                relay: info.relay.clone(),
                account: info.account.clone(),
                host: info.host.clone(),
                host_key: info.key.clone(),
                device_id: format!("cli-{:08x}", rand::random::<u32>()),
            };
            let name = flag(&args, "--name").unwrap_or_else(|| "命令行手机".into());
            let mut dev = device_of(&st, &name)?;
            let mut link = connect(&st, &token).await?;
            send(
                &mut link,
                Kind::Hs1Pair,
                "hs",
                &st.host,
                &dev.start(Some(&info.code_bytes()?))?,
            )
            .await?;
            let host_name = dev
                .finish(&wait_for(&mut link, Kind::Hs2, "hs").await?)?
                .unwrap_or_default();
            println!(
                "connected to 「{host_name}」. Approve “{name}” on the computer (设置 → 手机 App → 允许)…"
            );
            send(
                &mut link,
                Kind::Req,
                "pair",
                &st.host,
                &dev.seal(&Inner::PairConfirm)?,
            )
            .await?;
            match dev.open(&wait_for(&mut link, Kind::Res, "pair").await?)? {
                Inner::PairResult { ok: true, .. } => {
                    std::fs::write(&path, serde_json::to_vec_pretty(&st)?)?;
                    println!("paired. saved {}", path.display());
                }
                Inner::PairResult { error, .. } => {
                    bail!("the computer said no: {}", error.unwrap_or_default())
                }
                other => bail!("unexpected: {other:?}"),
            }
        }
        Some("call") => {
            let st: State = serde_json::from_slice(&std::fs::read(&path).with_context(|| {
                format!("no {} — run `loop-phone pair` first", path.display())
            })?)?;
            let cmd = pos.first().context("give the command, e.g. loop_today")?;
            let call_args: Value = pos
                .get(1)
                .map(|j| serde_json::from_str(j))
                .transpose()?
                .unwrap_or(Value::Null);
            let key =
                SoftKey::from_pkcs8(&unb64(&st.confirm_pkcs8)?).context("bad confirmation key")?;
            let mut dev = device_of(&st, "命令行手机")?;
            let mut link = connect(&st, &token).await?;
            send(&mut link, Kind::Hs1, "hs", &st.host, &dev.start(None)?).await?;
            dev.finish(&wait_for(&mut link, Kind::Hs2, "hs").await?)?;
            let sign = |m: &[u8]| key.sign(m);
            let ct = dev.seal_req(
                "1",
                cmd,
                &call_args,
                if args.iter().any(|a| a == "--confirm") {
                    Some(&sign)
                } else {
                    None
                },
            )?;
            send(&mut link, Kind::Req, "1", &st.host, &ct).await?;
            match dev.open(&wait_for(&mut link, Kind::Res, "1").await?)? {
                Inner::Res {
                    ok: true, result, ..
                } => println!("{}", serde_json::to_string_pretty(&result)?),
                Inner::Res { error, .. } => bail!("{}", error.unwrap_or_default()),
                other => bail!("unexpected: {other:?}"),
            }
        }
        _ => bail!(
            "usage: loop-phone pair '<loop://pair/…>' [--name N] --token T | loop-phone call <cmd> [json] [--confirm] --token T"
        ),
    }
    Ok(())
}
