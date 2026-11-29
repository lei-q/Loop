//! `loop-relay serve --listen 127.0.0.1:7878 --token <t>` runs the relay.
//! `loop-relay call --url ws://127.0.0.1:7878 --token <t> --account <a> --host <h> <cmd> [json]`
//! plays a phone: runs one command on the host and prints the answer (for trying the path by hand).

use anyhow::{Result, bail};
use loop_proto::client::{Hello, Link};
use loop_proto::{Frame, Role};
use std::time::Duration;

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

#[tokio::main]
async fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("serve") => {
            let listen = arg(&args, "--listen").unwrap_or_else(|| "127.0.0.1:7878".into());
            let token = arg(&args, "--token").or_else(|| std::env::var("LOOP_RELAY_TOKEN").ok());
            let Some(token) = token else { bail!("give --token <t> (or set LOOP_RELAY_TOKEN)") };
            let listener = tokio::net::TcpListener::bind(&listen).await?;
            log::info!("relay listening on {listen}");
            loop_relay::server::serve(listener, loop_relay::server::Config { token }).await
        }
        Some("call") => {
            let url = arg(&args, "--url").unwrap_or_else(|| "ws://127.0.0.1:7878".into());
            let (Some(token), Some(account), Some(host)) = (arg(&args, "--token"), arg(&args, "--account"), arg(&args, "--host")) else {
                bail!("call needs --token, --account and --host");
            };
            // Positional words are the command and its JSON; each --flag takes the word after it.
            let mut positional: Vec<&String> = vec![];
            let mut it = args.iter().skip(1);
            while let Some(a) = it.next() {
                if a.starts_with("--") {
                    it.next();
                } else {
                    positional.push(a);
                }
            }
            let Some(cmd) = positional.first() else { bail!("give the command, e.g. loop_today") };
            let call_args: serde_json::Value = positional.get(1).map(|j| serde_json::from_str(j)).transpose()?.unwrap_or(serde_json::Value::Null);
            let (mut link, hosts) = Link::connect(&url, Hello { role: Role::Device, account, id: format!("cli-{}", std::process::id()), name: "loop-relay call".into(), token }).await?;
            eprintln!("hosts online: {}", hosts.iter().map(|h| format!("{} ({})", h.name, h.id)).collect::<Vec<_>>().join(", "));
            link.send(&Frame::Req { id: "1".into(), host, cmd: cmd.to_string(), args: call_args, from: None }).await?;
            let answer = tokio::time::timeout(Duration::from_secs(30), async {
                while let Some(f) = link.recv().await? {
                    if let Frame::Res { id, ok, result, error } = f {
                        if id == "1" {
                            return anyhow::Ok((ok, result, error));
                        }
                    }
                }
                bail!("the relay closed the connection")
            })
            .await??;
            match answer {
                (true, result, _) => println!("{}", serde_json::to_string_pretty(&result)?),
                (false, _, error) => bail!("{}", error.unwrap_or_default()),
            }
            Ok(())
        }
        _ => bail!("usage: loop-relay serve [--listen addr] --token t | loop-relay call --token t --account a --host h <cmd> [json]"),
    }
}
