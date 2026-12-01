//! `loop-relay serve --listen 127.0.0.1:7878 --token <t>` runs the relay.
//! (To try the path by hand as a phone, use `loop-phone` from the loop-e2e crate.)

use anyhow::{Result, bail};

fn arg(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

#[tokio::main]
async fn main() -> Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) != Some("serve") {
        bail!("usage: loop-relay serve [--listen addr] --token t");
    }
    let listen = arg(&args, "--listen").unwrap_or_else(|| "127.0.0.1:7878".into());
    let Some(token) = arg(&args, "--token").or_else(|| std::env::var("LOOP_RELAY_TOKEN").ok()) else { bail!("give --token <t> (or set LOOP_RELAY_TOKEN)") };
    let listener = tokio::net::TcpListener::bind(&listen).await?;
    log::info!("relay listening on {listen}");
    let mut cfg = loop_relay::server::Config::new(token);
    // How long a computer may be gone, with work coming, before the user is told (default 5 minutes).
    if let Some(m) = arg(&args, "--offline-after-min").and_then(|m| m.parse::<f64>().ok()) {
        cfg.policy.offline_after = (m * 60_000.0) as i64;
    }
    loop_relay::server::serve(listener, cfg).await
}
