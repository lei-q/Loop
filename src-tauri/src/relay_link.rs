//! This computer's side of the relay (doc/MOBILE.md §3): connect out, stay connected, answer the
//! phones' requests through the same command table the window uses (`dispatch.rs`, with a
//! phone's rights), and tell them what happens (`bus.rs`).
//!
//! Configured with environment variables for now (the Loop account and `settings.json` replace
//! them when pairing lands); with `LOOP_RELAY_URL` unset nothing connects:
//!   LOOP_RELAY_URL      ws://relay-host:7878
//!   LOOP_RELAY_TOKEN    the relay's shared token
//!   LOOP_RELAY_ACCOUNT  which account's phones may reach this computer
//!   LOOP_RELAY_HOST_ID  (optional) a stable id for this computer, default `host-<hostname>`
//!   LOOP_RELAY_NAME     (optional) what phones call it, default 「电脑」

use crate::commands::AppState;
use crate::dispatch::{self, Origin};
use crate::takeover::Client;
use loop_proto::client::{Hello, Link};
use loop_proto::{Frame, Role};
use std::time::Duration;
use tokio::sync::mpsc;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub url: String,
    pub token: String,
    pub account: String,
    pub host_id: String,
    pub name: String,
}

impl Config {
    /// `None` = not configured (no URL) or incomplete.
    pub fn from_env(get: impl Fn(&str) -> Option<String>) -> Option<Config> {
        let url = get("LOOP_RELAY_URL").filter(|s| !s.trim().is_empty())?;
        let (Some(token), Some(account)) = (get("LOOP_RELAY_TOKEN"), get("LOOP_RELAY_ACCOUNT")) else {
            log::warn!("LOOP_RELAY_URL is set but LOOP_RELAY_TOKEN / LOOP_RELAY_ACCOUNT are not: not connecting to the relay");
            return None;
        };
        let host_id = get("LOOP_RELAY_HOST_ID").unwrap_or_else(|| format!("host-{}", get("HOSTNAME").or_else(|| get("HOST")).unwrap_or_else(|| "computer".into())));
        let name = get("LOOP_RELAY_NAME").unwrap_or_else(|| "电脑".into());
        Some(Config { url, token, account, host_id, name })
    }
}

pub fn start(state: AppState) {
    let Some(cfg) = Config::from_env(|k| std::env::var(k).ok()) else { return };
    log::info!("relay: connecting to {} as {} ({})", cfg.url, cfg.host_id, cfg.account);
    tauri::async_runtime::spawn(async move {
        let mut wait = Duration::from_secs(1);
        loop {
            let started = std::time::Instant::now();
            match session(&state, &cfg).await {
                Ok(()) => log::info!("relay: connection closed"),
                Err(e) => log::warn!("relay: {e:#}"),
            }
            if state.engine.stop.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            // A connection that held for a while starts the back-off over; one that fails at once backs off.
            if started.elapsed() > Duration::from_secs(30) {
                wait = Duration::from_secs(1);
            }
            tokio::time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(30));
        }
    });
}

async fn session(state: &AppState, cfg: &Config) -> anyhow::Result<()> {
    let hello = Hello { role: Role::Host, account: cfg.account.clone(), id: cfg.host_id.clone(), name: cfg.name.clone(), token: cfg.token.clone() };
    let (mut link, _) = Link::connect(&cfg.url, hello).await?;
    log::info!("relay: online");
    let mut events = state.engine.bus.subscribe();
    // Answers come from tasks, one per request, so a slow command does not hold up the others.
    let (done_tx, mut done_rx) = mpsc::channel::<Frame>(256);
    loop {
        tokio::select! {
            f = link.recv() => {
                match f? {
                    None => return Ok(()),
                    Some(Frame::Req { id, cmd, args, from, .. }) => {
                        let Some(from) = from else { continue };
                        let (host, tx) = (state.clone(), done_tx.clone());
                        tokio::spawn(async move {
                            let reply = answer(host, from.id, from.name, id, cmd, args).await;
                            let _ = tx.send(reply).await;
                        });
                    }
                    Some(Frame::Error { message }) => anyhow::bail!("the relay said: {message}"),
                    Some(_) => {}
                }
            }
            Some(reply) = done_rx.recv() => link.send(&reply).await?,
            ev = events.recv() => {
                match ev {
                    Ok(ev) => link.send(&Frame::Evt { name: ev.name, payload: ev.payload, to: None }).await?,
                    // Some events were missed (a burst): the phone refreshes on the next `changed`.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => return Ok(()),
                }
            }
        }
    }
}

/// Run one command as the phone that asked. A phone never counts as having passed its biometric
/// check here: that proof has to be signed by the phone and is not part of protocol v0.
async fn answer(host: AppState, device_id: String, device_name: String, id: String, cmd: String, args: serde_json::Value) -> Frame {
    let who = Client { id: device_id, name: device_name };
    match dispatch::call(host, who, Origin::Remote { confirmed: false }, &cmd, args).await {
        Ok(v) => Frame::ok(id, v),
        Err(e) => Frame::fail(id, e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let m: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |k| m.get(k).cloned()
    }

    #[test]
    fn nothing_connects_without_a_url() {
        assert_eq!(Config::from_env(env(&[])), None);
        assert_eq!(Config::from_env(env(&[("LOOP_RELAY_URL", " ")])), None);
    }

    #[test]
    fn a_url_without_a_token_or_account_is_not_enough() {
        assert_eq!(Config::from_env(env(&[("LOOP_RELAY_URL", "ws://r:1")])), None);
        assert_eq!(Config::from_env(env(&[("LOOP_RELAY_URL", "ws://r:1"), ("LOOP_RELAY_TOKEN", "t")])), None);
    }

    #[test]
    fn defaults_for_the_id_and_the_name() {
        let c = Config::from_env(env(&[("LOOP_RELAY_URL", "ws://r:1"), ("LOOP_RELAY_TOKEN", "t"), ("LOOP_RELAY_ACCOUNT", "a"), ("HOSTNAME", "mbp")])).unwrap();
        assert_eq!((c.host_id.as_str(), c.name.as_str()), ("host-mbp", "电脑"));
        let c = Config::from_env(env(&[("LOOP_RELAY_URL", "ws://r:1"), ("LOOP_RELAY_TOKEN", "t"), ("LOOP_RELAY_ACCOUNT", "a"), ("LOOP_RELAY_HOST_ID", "home"), ("LOOP_RELAY_NAME", "家里")])).unwrap();
        assert_eq!((c.host_id.as_str(), c.name.as_str()), ("home", "家里"));
    }
}
